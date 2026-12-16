import { desc, eq, sql } from "drizzle-orm";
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
 * Tvar zásoby v POSLEDNOM PRIJATOM exporte katalógu. Poradie podľa poslednej
 * kontroly (`last_confirmed_at`, staršie riadky ho nemajú → `fetched_at`): aj
 * duplicitný import potvrdzuje, že e-shop práve teraz exportuje tento tvar.
 */
export async function lastAcceptedStockShape(db: SelectExecutor): Promise<ExportStockShape> {
  const [row] = await db
    .select({ stockWarehouses: catalogSnapshots.stockWarehouses })
    .from(catalogSnapshots)
    .where(eq(catalogSnapshots.verdict, "accepted"))
    .orderBy(desc(sql`coalesce(${catalogSnapshots.lastConfirmedAt}, ${catalogSnapshots.fetchedAt})`), desc(catalogSnapshots.id))
    .limit(1);
  if (row === undefined) return { kind: "none" };
  const warehouses = row.stockWarehouses ?? [];
  return warehouses.length === 0 ? { kind: "single" } : { kind: "multi", warehouses };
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
    const shape = await lastAcceptedStockShape(db);
    if (shape.kind === "multi" && !shape.warehouses.includes(name)) {
      return {
        ok: false,
        error: `Sklad „${name}" v poslednom zozname produktov zo Shoptetu nie je. Vyberte jeden z: ${shape.warehouses.join(", ")}.`,
      };
    }
  }
  await db
    .insert(supplierWarehouseSettings)
    .values({ id: SUPPLIER_WAREHOUSE_SETTINGS_ID, name, updatedAt: now })
    .onConflictDoUpdate({ target: supplierWarehouseSettings.id, set: { name, updatedAt: now } });
  return { ok: true, name };
}

export type StateStockColumnDecision = { readonly ok: true; readonly column: StateStockColumn } | { readonly ok: false; readonly reason: string };

/**
 * Do ktorého stĺpca smie stavový zápis zapísať zásobu 0. Jeden sklad → `stock`
 * (ako doteraz). Viac skladov → LEN `stock:<sklad dodávateľov>`, a to iba keď je
 * nastavený a posledný prijatý export ho obsahuje. Inak (aj bez prijatého
 * exportu) sa nezapisuje nič — nikdy `stock`, nikdy iný sklad.
 */
export async function resolveStateStockColumn(db: SelectExecutor): Promise<StateStockColumnDecision> {
  const shape = await lastAcceptedStockShape(db);
  if (shape.kind === "none") {
    return {
      ok: false,
      reason:
        "Appka ešte nemá žiadny prijatý zoznam produktov zo Shoptetu, takže nevie, koľko skladov e-shop má. Stavy produktov do Shoptetu nezapíše, kým sa zoznam produktov úspešne nenačíta.",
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
      title: "Stavy produktov sa nezapisujú do Shoptetu — chýba sklad dodávateľov",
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
