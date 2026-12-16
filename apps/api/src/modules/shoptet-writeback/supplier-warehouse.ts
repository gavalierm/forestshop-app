import { desc, eq, gt, inArray, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { catalogSnapshots, supplierWarehouseSettings, variants } from "../../db/schema.js";
import { log } from "../../logger.js";
import { STOCK_WAREHOUSE_PREFIX } from "../catalog/map-row.js";
import { autoResolveByDedupKey, upsertUpozornenie } from "../upozornenia/service.js";
import type { StateStockColumn } from "./csv.js";

// Sklad dodávateľov pri e-shope s viacerými skladmi. Shoptet pri dvoch skladoch
// zapíše starý stĺpec `stock` do PREDVOLENÉHO skladu = predajne, takže spätný
// zápis stavov („zásoba 0") by vynuloval predajňu. Zapisovať sa smie len do
// `stock:<sklad dodávateľov>`, a ten názov zadáva človek (názvy skladov ešte nie
// sú rozhodnuté a premenovanie skladu premenuje stĺpec).
export const SUPPLIER_WAREHOUSE_SETTINGS_ID = "default";

export const SUPPLIER_WAREHOUSE_DEDUP_KEY = "zapis-stavov:sklad-dodavatelov";

/**
 * Spoločný zámok zápisu zásoby do Shoptetu (`.claude/rules/scheduler.md`):
 * automatika (`restock/run.ts`) aj stavový zápis (`run-state-writeback.ts`) ho
 * držia počas celého behu od výberu riadkov po zápis do DB. Bez neho by
 * restock mohol vybrať veľkosť, stavový zápis medzitým zapísať 0 pre ručnú
 * značku a restock potom 1000 cez ňu — značka by sa v Shoptete stratila.
 */
export const STOCK_WRITE_LOCK_KEY = 787_878_011;

export async function withStockWriteLock<T>(db: Database, run: () => Promise<T>): Promise<T> {
  const lockClient = await db.$client.connect();
  try {
    await lockClient.query("select pg_advisory_lock($1)", [STOCK_WRITE_LOCK_KEY]);
    return await run();
  } finally {
    await lockClient.query("select pg_advisory_unlock($1)", [STOCK_WRITE_LOCK_KEY]);
    lockClient.release();
  }
}

const SETTINGS_HINT = "Nastavte ho v appke: Párovanie → Sklad dodávateľov.";

type SelectExecutor = Pick<Database, "select">;

/** `null` = nenastavené (chýbajúci riadok aj prázdna hodnota). */
export async function getSupplierWarehouseName(db: SelectExecutor): Promise<string | null> {
  const [row] = await db
    .select({ name: supplierWarehouseSettings.name })
    .from(supplierWarehouseSettings)
    .where(eq(supplierWarehouseSettings.id, SUPPLIER_WAREHOUSE_SETTINGS_ID));
  const name = row?.name ?? null;
  return name === null || name === "" ? null : name;
}

export type ExportStockShape =
  | { readonly kind: "none" }
  | { readonly kind: "single" }
  | { readonly kind: "multi"; readonly warehouses: readonly string[] };

/**
 * Tvar zásoby v POSLEDNOM PRIJATOM exporte katalógu, poradie podľa `fetched_at`
 * (rovnako ako brána v `catalog/ingest.ts`). Nie podľa `last_confirmed_at`:
 * duplicitné stiahnutie STARŠIEHO exportu (napr. jedného skladu) mu ho posunie
 * a tvar by sa vrátil k `stock` = predajňa.
 */
export async function lastAcceptedStockShape(db: SelectExecutor): Promise<ExportStockShape> {
  return (await stockShapeState(db)).lastAccepted;
}

function shapeOf(warehouses: readonly string[] | null): ExportStockShape {
  return warehouses === null || warehouses.length === 0 ? { kind: "single" } : { kind: "multi", warehouses };
}

function sameWarehouses(a: readonly string[] | null, b: readonly string[] | null): boolean {
  const x = [...(a ?? [])].sort();
  const y = [...(b ?? [])].sort();
  return x.length === y.length && x.every((name, i) => name === y[i]);
}

interface StockShapeState {
  readonly lastAccepted: ExportStockShape;
  // Sklady odmietnutých exportov NOVŠÍCH než posledný prijatý, ktorých tvar sa
  // od neho líši (pridaný či premenovaný sklad, kým ho brána neprijala) — len
  // na výber názvu skladu v nastavení.
  readonly newerDifferent: readonly (readonly string[] | null)[];
  // Prečo tvar e-shopu nie je istý; `null` = istý (zápis smie ísť).
  readonly uncertain: string | null;
  // Čas poslednej kontroly exportu (`coalesce(last_confirmed_at, fetched_at)`).
  readonly latestCheckedAt: Date | null;
}

// Import katalógu beží každú hodinu (`catalogImportJob`). Posledná kontrola
// staršia než tri cykly = sťahovanie zlyháva (výpadok, blok Shoptetu, zmenená
// adresa exportu po pridaní skladu) a tvar e-shopu nie je istý.
export const STOCK_SHAPE_MAX_AGE_MS = 3 * 60 * 60 * 1000;
const STALE =
  "Zoznam produktov zo Shoptetu sa už viac ako 3 hodiny nepodarilo stiahnuť, takže appka nevie isto, koľko skladov e-shop teraz má. Aby nevynulovala zásobu predajne, stavy produktov do Shoptetu nezapisuje; zápis sa obnoví po ďalšom úspešnom stiahnutí zoznamu produktov."

const LATEST_REJECTED =
  "Posledný zoznam produktov zo Shoptetu appka odmietla (pozri kartu o odmietnutom importe), takže nevie isto, koľko skladov e-shop teraz má. Aby nevynulovala zásobu predajne, stavy produktov do Shoptetu nezapisuje, kým sa ďalší zoznam produktov neprijme. Ak bol v Shoptete pridaný alebo premenovaný sklad, nastavte sklad dodávateľov v appke: Párovanie → Sklad dodávateľov.";
const SHAPE_CHANGED =
  "Shoptet práve poslal rovnaký zoznam produktov ako kedysi predtým, ale s iným počtom či názvami skladov, než má posledný prijatý. Appka nevie isto, koľko skladov e-shop teraz má, a stavy produktov do Shoptetu nezapisuje, aby nevynulovala zásobu predajne. Skontrolujte sklady v Shoptete; zápis sa obnoví po ďalšom prijatom zozname produktov.";

async function stockShapeState(db: SelectExecutor): Promise<StockShapeState> {
  const [accepted] = await db
    .select({ id: catalogSnapshots.id, fetchedAt: catalogSnapshots.fetchedAt, stockWarehouses: catalogSnapshots.stockWarehouses })
    .from(catalogSnapshots)
    .where(eq(catalogSnapshots.verdict, "accepted"))
    .orderBy(desc(catalogSnapshots.fetchedAt), desc(catalogSnapshots.id))
    .limit(1);
  if (accepted === undefined) return { lastAccepted: { kind: "none" }, newerDifferent: [], uncertain: null, latestCheckedAt: null };
  // Posledná KONTROLA exportu: nový export (prijatý či odmietnutý) aj duplicitné
  // stiahnutie, ktoré posúva `last_confirmed_at` už prijatého riadku. Zápis
  // smie ísť, len keď posledná kontrola prešla a jej tvar je tvar posledného
  // prijatého — odmietnutý export (aj nečitateľný, bez hlavičky) môže byť
  // e-shop s novým skladom, duplikát staršieho exportu iný tvar e-shopu.
  const [latest] = await db
    .select({
      id: catalogSnapshots.id,
      verdict: catalogSnapshots.verdict,
      stockWarehouses: catalogSnapshots.stockWarehouses,
      checkedAt: sql<Date>`coalesce(${catalogSnapshots.lastConfirmedAt}, ${catalogSnapshots.fetchedAt})`.mapWith(catalogSnapshots.fetchedAt),
    })
    .from(catalogSnapshots)
    .orderBy(
      desc(sql`coalesce(${catalogSnapshots.lastConfirmedAt}, ${catalogSnapshots.fetchedAt})`),
      desc(catalogSnapshots.fetchedAt),
      desc(catalogSnapshots.id),
    )
    .limit(1);
  let uncertain: string | null = null;
  if (latest !== undefined && latest.verdict !== "accepted") uncertain = LATEST_REJECTED;
  else if (latest !== undefined && latest.id !== accepted.id && !sameWarehouses(latest.stockWarehouses, accepted.stockWarehouses)) {
    uncertain = SHAPE_CHANGED;
  }
  const newer = await db
    .select({ stockWarehouses: catalogSnapshots.stockWarehouses })
    .from(catalogSnapshots)
    .where(gt(catalogSnapshots.fetchedAt, accepted.fetchedAt));
  return {
    lastAccepted: shapeOf(accepted.stockWarehouses),
    newerDifferent: newer.map((r) => r.stockWarehouses).filter((w) => !sameWarehouses(w, accepted.stockWarehouses)),
    uncertain,
    latestCheckedAt: latest?.checkedAt ?? null,
  };
}

export type SaveSupplierWarehouseResult = { readonly ok: true; readonly name: string | null } | { readonly ok: false; readonly error: string };

/**
 * Uloží názov skladu dodávateľov presne (diakritika, medzery vnútri), len orezaný;
 * prázdny = zrušiť nastavenie. Keď posledný prijatý export má viac skladov,
 * názov musí byť jeden z nich — preklep by inak zastavil zápis stavov až v noci.
 */
export async function saveSupplierWarehouseName(db: Database, rawName: string | null, now: Date): Promise<SaveSupplierWarehouseResult> {
  const trimmed = rawName?.trim() ?? "";
  const name = trimmed === "" ? null : trimmed;
  if (name !== null) {
    // Povolené sú sklady posledného prijatého exportu AJ novších odmietnutých —
    // po premenovaní skladu v Shoptete brána každý nový export odmietne, kým
    // sa tu nenastaví NOVÝ názov; bez tohto by sa nedal uložiť (zamrznutie).
    const known = await knownWarehouses(db);
    if (known.length > 0 && !known.includes(name)) {
      return {
        ok: false,
        error: `Sklad „${name}" v posledných zoznamoch produktov zo Shoptetu nie je. Vyberte jeden z: ${known.join(", ")}.`,
      };
    }
  }
  await db
    .insert(supplierWarehouseSettings)
    .values({ id: SUPPLIER_WAREHOUSE_SETTINGS_ID, name, updatedAt: now })
    .onConflictDoUpdate({ target: supplierWarehouseSettings.id, set: { name, updatedAt: now } });
  return { ok: true, name };
}

/** Sklady posledného prijatého exportu a novších odmietnutých, bez duplicít, v poradí výskytu. */
export async function knownWarehouses(db: SelectExecutor): Promise<readonly string[]> {
  const state = await stockShapeState(db);
  const all = [...(state.lastAccepted.kind === "multi" ? state.lastAccepted.warehouses : []), ...state.newerDifferent.flatMap((w) => w ?? [])];
  return [...new Set(all)];
}

export type StateStockColumnDecision = { readonly ok: true; readonly column: StateStockColumn } | { readonly ok: false; readonly reason: string };

/**
 * Do ktorého stĺpca smie stavový zápis zapísať zásobu 0. Jeden sklad → `stock`
 * (ako doteraz). Viac skladov → LEN `stock:<sklad dodávateľov>`, a to iba keď je
 * nastavený a posledný prijatý export ho obsahuje. Inak (aj bez prijatého
 * exportu) sa nezapisuje nič — nikdy `stock`, nikdy iný sklad.
 */
export async function resolveStateStockColumn(db: SelectExecutor, now: Date): Promise<StateStockColumnDecision> {
  const state = await stockShapeState(db);
  const shape = state.lastAccepted;
  if (shape.kind === "none") {
    return {
      ok: false,
      reason:
        "Appka ešte nemá žiadny prijatý zoznam produktov zo Shoptetu, takže nevie, koľko skladov e-shop má. Stavy produktov do Shoptetu nezapíše, kým sa zoznam produktov úspešne nenačíta.",
    };
  }
  if (state.uncertain !== null) return { ok: false, reason: state.uncertain };
  if (state.latestCheckedAt !== null && now.getTime() - state.latestCheckedAt.getTime() > STOCK_SHAPE_MAX_AGE_MS) {
    return { ok: false, reason: STALE };
  }
  if (shape.kind === "single") return { ok: true, column: "stock" };
  const sklady = shape.warehouses.join(", ");
  const name = await getSupplierWarehouseName(db);
  if (name === null) {
    return {
      ok: false,
      reason: `E-shop má viac skladov (${sklady}) a appka nevie, ktorý z nich je sklad dodávateľov. Aby nevynulovala zásobu predajne, stavy produktov do Shoptetu nezapisuje. ${SETTINGS_HINT}`,
    };
  }
  if (!shape.warehouses.includes(name)) {
    return {
      ok: false,
      reason: `Sklad dodávateľov nastavený v appke („${name}") v poslednom zozname produktov zo Shoptetu nie je (sklady: ${sklady}) — možno bol v Shoptete premenovaný. Aby nevynulovala zásobu predajne, appka stavy produktov do Shoptetu nezapisuje. ${SETTINGS_HINT}`,
    };
  }
  return { ok: true, column: `${STOCK_WAREHOUSE_PREFIX}${name}` };
}

/** Názov skladu dodávateľov zo stĺpca zásoby; `null` = jeden sklad (`stock`). */
export function supplierWarehouseOfColumn(column: StateStockColumn): string | null {
  return column === "stock" ? null : column.slice(STOCK_WAREHOUSE_PREFIX.length);
}

/**
 * Stĺpec zásoby pre ZOBRAZENIE (overovací zoznam automatiky) — rovnaký tvar ako
 * `resolveStateStockColumn`, ale bez kontroly čerstvosti a istoty posledného
 * exportu (zápis ich kontroluje sám). `null` = viac skladov a sklad
 * dodávateľov nie je nastavený alebo ho posledný prijatý export nemá.
 */
export async function currentStockColumn(db: SelectExecutor): Promise<StateStockColumn | null> {
  const shape = await lastAcceptedStockShape(db);
  if (shape.kind !== "multi") return "stock";
  const name = await getSupplierWarehouseName(db);
  return name !== null && shape.warehouses.includes(name) ? `${STOCK_WAREHOUSE_PREFIX}${name}` : null;
}

type UpdateExecutor = Pick<Database, "update">;

/**
 * Po POTVRDENOM zápise zásoby do Shoptetu (automatika aj stavový zápis) ju
 * zapíše aj do našej DB: pri viacerých skladoch `stock_by_warehouse[sklad
 * dodávateľov]` = zapísaná hodnota a `stock` = súčet skladov (sklad predajne
 * ostáva z posledného importu), pri jednom sklade `stock` = zapísaná hodnota.
 * Zápis 0 si variant pamätá (`app_off_written_at`) — katalógový import podľa
 * toho nezamení vlastný zápis appky za ručné vypnutie či zapnutie
 * (`restock/manual-off.ts`).
 */
export async function recordWrittenStock(
  db: UpdateExecutor,
  codes: readonly string[],
  value: number,
  column: StateStockColumn,
  writtenAt: Date,
): Promise<void> {
  if (codes.length === 0) return;
  const warehouse = supplierWarehouseOfColumn(column);
  const offAt = value <= 0 ? { appOffWrittenAt: writtenAt } : {};
  if (warehouse === null) {
    await db.update(variants).set({ stock: value, ...offAt }).where(inArray(variants.code, [...codes]));
    return;
  }
  const merged = sql`coalesce(${variants.stockByWarehouse}, '{}'::jsonb) || jsonb_build_object(${warehouse}::text, ${value}::integer)`;
  await db
    .update(variants)
    .set({
      stockByWarehouse: merged,
      stock: sql`(select coalesce(sum(e.value::integer), 0)::integer from jsonb_each_text(${merged}) as e)`,
      ...offAt,
    })
    .where(inArray(variants.code, [...codes]));
}

/** Karta v Upozorneniach (zdieľaná zapisovacia cesta); jej zlyhanie len zaloguje — zápis do Shoptetu sa aj tak nespustí. */
export async function raiseSupplierWarehouseCard(db: Database, reason: string, now: Date): Promise<void> {
  try {
    await upsertUpozornenie(db, {
      type: "sklad_dodavatelov",
      source: "appka",
      title: "Stavy produktov sa nezapisujú do Shoptetu — sklad dodávateľov nie je istý",
      details: reason,
      link: "/?tab=pairing-review",
      dedupKey: SUPPLIER_WAREHOUSE_DEDUP_KEY,
      now,
    });
  } catch (error) {
    log.error({ error: String(error), dedupKey: SUPPLIER_WAREHOUSE_DEDUP_KEY }, "kartu o sklade dodávateľov sa nepodarilo zapísať");
  }
}

/** Zápis stavov smie bežať → otvorenú kartu zatvorí (znova-ohlásiteľná kategória). */
export async function resolveSupplierWarehouseCard(db: Database, now: Date): Promise<void> {
  try {
    await autoResolveByDedupKey(db, SUPPLIER_WAREHOUSE_DEDUP_KEY, now);
  } catch (error) {
    log.error({ error: String(error), dedupKey: SUPPLIER_WAREHOUSE_DEDUP_KEY }, "kartu o sklade dodávateľov sa nepodarilo zatvoriť");
  }
}
