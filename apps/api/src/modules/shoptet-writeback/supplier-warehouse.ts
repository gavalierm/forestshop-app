import { desc, eq, gt } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { catalogSnapshots, supplierWarehouseSettings } from "../../db/schema.js";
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
  // od neho líši (pridaný či premenovaný sklad, kým ho brána neprijala).
  readonly newerDifferent: readonly (readonly string[] | null)[];
}

async function stockShapeState(db: SelectExecutor): Promise<StockShapeState> {
  const [accepted] = await db
    .select({ fetchedAt: catalogSnapshots.fetchedAt, stockWarehouses: catalogSnapshots.stockWarehouses })
    .from(catalogSnapshots)
    .where(eq(catalogSnapshots.verdict, "accepted"))
    .orderBy(desc(catalogSnapshots.fetchedAt), desc(catalogSnapshots.id))
    .limit(1);
  if (accepted === undefined) return { lastAccepted: { kind: "none" }, newerDifferent: [] };
  const newer = await db
    .select({ stockWarehouses: catalogSnapshots.stockWarehouses })
    .from(catalogSnapshots)
    .where(gt(catalogSnapshots.fetchedAt, accepted.fetchedAt));
  return {
    lastAccepted: shapeOf(accepted.stockWarehouses),
    newerDifferent: newer.map((r) => r.stockWarehouses).filter((w) => !sameWarehouses(w, accepted.stockWarehouses)),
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
export async function resolveStateStockColumn(db: SelectExecutor): Promise<StateStockColumnDecision> {
  const state = await stockShapeState(db);
  const shape = state.lastAccepted;
  if (shape.kind === "none") {
    return {
      ok: false,
      reason:
        "Appka ešte nemá žiadny prijatý zoznam produktov zo Shoptetu, takže nevie, koľko skladov e-shop má. Stavy produktov do Shoptetu nezapíše, kým sa zoznam produktov úspešne nenačíta.",
    };
  }
  // Novší export s INÝMI skladmi bol odmietnutý (pridaný sklad, premenovanie,
  // preklep v nastavení): e-shop už nemusí mať tvar posledného prijatého, takže
  // ani `stock`, ani starý `stock:<sklad>` nie sú isté.
  if (state.newerDifferent.length > 0) {
    return {
      ok: false,
      reason:
        "Shoptet poslal zoznam produktov s inými skladmi, než mal posledný prijatý, a appka ho odmietla (karta o odmietnutom importe). Kým sa nový zoznam produktov neprijme, appka stavy produktov do Shoptetu nezapisuje, aby nevynulovala zásobu predajne. Skontrolujte sklad dodávateľov v appke: Párovanie → Sklad dodávateľov.",
    };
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
