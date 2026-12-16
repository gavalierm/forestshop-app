// Ručne vypnutá veľkosť (rozhodnutie majiteľa 3. 12. 2026 o ručnom vypnutí): „Vypredané → Skladom" nezapne
// veľkosť, ktorú vypol niekto iný než dodávateľ, a nahlási ju na Upozorneniach.
//
// Signál „kto vypol" (`StockWatch`):
//  - JEDEN sklad: katalógový import zistí, že variantu klesla zásoba z > 0 na
//    <= 0 (nový stav `out_of_stock`). Ak dodávateľ v tom čase mal platné
//    potvrdenie `available` (≤ 48 h, `restockEligible`), vypnutie neprišlo od
//    dodávateľa → `variant.manual_off_at` + karta „posúď".
//  - VIAC skladov (rozhodnutie majiteľa 16. 12. 2026): sleduje sa IBA sklad
//    dodávateľov (`stock_by_warehouse[sklad dodávateľov]`), pokles z > 0 na
//    <= 0, ktorý nespravila appka. Sklad dodávateľov mení len automatika appky
//    (1000 / 0) a človek, takže každý taký pokles je ručné vypnutie — značka
//    vznikne aj bez potvrdenia dodávateľa, karta len pri potvrdenom „má"
//    (inak ju ukáže automatika, keď dodávateľ znova hlási „má",
//    `switch-off.ts`). Pokles skladu PREDAJNE (predaj, nároky) ani jeho
//    zvýšenie (storno) nie je ručné vypnutie ani zapnutie.
//
// Vlastný zápis appky sa za ručné vypnutie nepovažuje:
//  - zápis restocku, ktorý export ešte nevidel (`restock_event.at` ≥ začiatok
//    importu, `findStockChanges`);
//  - zápis 0 appkou (automatika aj stavový zápis, `app_off_written_at`) po
//    importe, ktorý naposledy nastavil hodnotu v DB (`last_seen_at`) — starší
//    export ju mohol v DB vrátiť na kladnú;
//  - produkt s rozhodnutím Párovania „Dodávateľ nemá skladom" / „Predaj
//    skončil" (`automationScope`).
//
// Značka sa zruší (a karta sa sama zatvorí): pri jednom sklade, keď variant
// znova prejde do `sellable`; pri viacerých, keď import ukáže ZVÝŠENIE skladu
// dodávateľov (ručné zapnutie v Shoptete); vždy, keď variant prejde do
// `discontinued` (predaj skončil). Značka z tlačidla, ktorú stavový zápis
// ešte neposlal (`manual_off_synced_at`), ani značka, ktorej 0 appka
// zapísala po začiatku importu, sa nezruší. Zruší ju aj „✓ Vybavené" na
// karte a tlačidlo „Zrušiť značku" (rozhodnutie majiteľa 6. 12. 2026,
// `upozornenia/service.ts`'s `clearManualOffMark`).
//
// Neoznačuje sa nič, čo automatika aj tak nemení (`automationScope`,
// `restock/queries.ts`). Veľkosti vypnuté PRED nasadením (pokles zásoby už
// nikto nezachytí) rieši jednorazové východisko `applyManualOffBaseline`.
//
// Beží VNÚTRI transakcie katalógového importu (`catalog/ingest.ts`), takže
// značka aj karta vzniknú alebo zaniknú spolu s importom.

import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, ne, not, notExists, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import {
  pairingDecisions,
  pairingVariantLinks,
  products,
  productSupplierLinkOverrides,
  restockEvents,
  restockManualOffBaseline,
  shopProductUrl,
  supplierStock,
  variants,
} from "../../db/schema.js";
import { getZonedDateParts } from "../../timezone.js";
import { autoResolveByDedupKey, PRODUKT_ZNACKA_DEDUP_PREFIX, upsertUpozornenie, VELKOST_VYPNUTA_DEDUP_PREFIX } from "../upozornenia/service.js";
import { automationScope, restockEligible, soldOutRestockBranch, supplierStockOfVariant, switchOnBranch, warehouseStockSql } from "./queries.js";

export type ManualOffExecutor = Pick<Database, "insert" | "select" | "update">;

/**
 * Čo katalógový import sleduje (`catalog/ingest.ts`):
 *  - `total` — export s jedným stĺpcom `stock` (celková zásoba);
 *  - `warehouse` — export so skladmi a nastaveným skladom dodávateľov, ktorý
 *    export má; `baseline` = posledný prijatý export ho mal tiež (východisko
 *    smie označovať — pri prechode na sklady je sklad dodávateľov nový);
 *  - `none` — export so skladmi bez známeho skladu dodávateľov (nič sa
 *    neoznačí ani nezruší okrem prechodu do `discontinued`).
 */
export type StockWatch =
  | { readonly kind: "total" }
  | { readonly kind: "warehouse"; readonly name: string; readonly baseline: boolean }
  | { readonly kind: "none" };

/**
 * `StockWatch` importu so sklady `warehouses` (`null` = jediný `stock`), pri
 * nastavenom sklade dodávateľov `supplierWarehouse` a skladoch posledného
 * prijatého exportu `previousWarehouses`.
 */
export function manualOffWatch(
  warehouses: readonly string[] | null,
  supplierWarehouse: string | null,
  previousWarehouses: readonly string[] | null,
): StockWatch {
  if (warehouses === null) return { kind: "total" };
  if (supplierWarehouse === null || !warehouses.includes(supplierWarehouse)) return { kind: "none" };
  return { kind: "warehouse", name: supplierWarehouse, baseline: previousWarehouses?.includes(supplierWarehouse) === true };
}

const BATCH_SIZE = 500;
const BASELINE_ID = "default";

export function manualOffDedupKey(code: string): string {
  return `${VELKOST_VYPNUTA_DEDUP_PREFIX}${code}`;
}

/** Karta produktu so značkou „Dodávateľ nemá skladom", ktorý dodávateľ znova má (`switch-off.ts`). */
export function productMarkDedupKey(productKey: string): string {
  return `${PRODUKT_ZNACKA_DEDUP_PREFIX}${productKey}`;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function formatLocalDateTime(instant: Date): string {
  const { year, month, day, hour, minute } = getZonedDateParts(instant);
  return `${String(day)}. ${String(month)}. ${String(year)} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export interface StockChanges {
  /** Pokles zásoby (jeden sklad) alebo skladu dodávateľov (viac skladov) z > 0 na <= 0. */
  readonly dropped: readonly string[];
  /** Zvýšenie skladu dodávateľov z <= 0 na > 0 pri veľkosti so značkou (len viac skladov). */
  readonly raised: readonly string[];
}

interface ImportedVariant {
  readonly code: string;
  readonly state: string;
  readonly stockByWarehouse: Readonly<Record<string, number>> | null;
}

/**
 * Volá sa PRED zápisom variantov nového importu: kódy, ktorým nový import
 * znížil sledovanú zásobu na <= 0 z > 0 v DB (a neboli ukončené), a pri
 * viacerých skladoch kódy so značkou, ktorým zvýšil sklad dodávateľov.
 *
 * Pokles vynechá, keď ho spravila appka:
 *  - restock potvrdil zápis (`restock_event.at` = okamih potvrdeného importu,
 *    `restock/run.ts`) v okamihu `importStartedAt` alebo neskôr — export
 *    stiahnutý pred zápisom ešte nesie starú 0. `importStartedAt` je `now`
 *    katalógového importu, zachytený PRED stiahnutím exportu;
 *  - appka zapísala 0 (`app_off_written_at`) v okamihu posledného importu,
 *    ktorý hodnotu v DB nastavil (`last_seen_at`), alebo neskôr — starší export
 *    ju v DB vrátil na kladnú a tento import vidí len zápis appky.
 * Zvýšenie vynechá, keď appka zapísala 0 v okamihu `importStartedAt` alebo
 * neskôr (export môže byť starší než zápis).
 */
export async function findStockChanges(
  tx: ManualOffExecutor,
  records: readonly ImportedVariant[],
  importStartedAt: Date,
  watch: StockWatch,
): Promise<StockChanges> {
  if (watch.kind === "none") return { dropped: [], raised: [] };
  const restockedSinceDownload = tx
    .select({ one: sql`1` })
    .from(restockEvents)
    .where(and(eq(restockEvents.variantCode, variants.code), gte(restockEvents.at, importStartedAt)));
  const notAppOffSinceLastImport = or(isNull(variants.appOffWrittenAt), sql`${variants.appOffWrittenAt} < ${variants.lastSeenAt}`) as SQL;

  const supplierValue = (r: ImportedVariant): number | null => (watch.kind === "warehouse" ? (r.stockByWarehouse?.[watch.name] ?? null) : null);
  const dropCandidates =
    watch.kind === "total"
      ? records.filter((r) => r.state === "out_of_stock").map((r) => r.code)
      : records.filter((r) => r.state !== "discontinued" && (supplierValue(r) ?? 1) <= 0).map((r) => r.code);
  const dbWasPositive =
    watch.kind === "total"
      ? gt(variants.stock, 0)
      : and(sql`(${variants.stockByWarehouse} ->> ${watch.name}) is not null`, gt(warehouseStockSql(watch.name), 0));

  const dropped: string[] = [];
  for (const batch of chunk(dropCandidates, BATCH_SIZE)) {
    const rows = await tx
      .select({ code: variants.code })
      .from(variants)
      .where(and(inArray(variants.code, batch), dbWasPositive, ne(variants.state, "discontinued"), notExists(restockedSinceDownload), notAppOffSinceLastImport));
    dropped.push(...rows.map((r) => r.code));
  }

  const raised: string[] = [];
  if (watch.kind === "warehouse") {
    const riseCandidates = records.filter((r) => (supplierValue(r) ?? 0) > 0).map((r) => r.code);
    for (const batch of chunk(riseCandidates, BATCH_SIZE)) {
      const rows = await tx
        .select({ code: variants.code })
        .from(variants)
        .where(
          and(
            inArray(variants.code, batch),
            isNotNull(variants.manualOffAt),
            sql`(${variants.stockByWarehouse} ->> ${watch.name}) is not null`,
            lte(warehouseStockSql(watch.name), 0),
            or(isNull(variants.appOffWrittenAt), sql`${variants.appOffWrittenAt} < ${importStartedAt}`),
          ),
        );
      raised.push(...rows.map((r) => r.code));
    }
  }
  return { dropped, raised };
}

type MarkReason = "drop" | "baseline";

/**
 * Označí veľkosti spĺňajúce `scope`, ktoré automatika smie meniť, a založí/
 * obnoví im kartu, keď ich dodávateľ potvrdene má (`restockEligible`).
 * `requireSupplier` = označiť LEN tie s potvrdeným „má" (jeden sklad, kde sa
 * ručné vypnutie od vypnutia podľa dodávateľa inak rozlíšiť nedá, a
 * východisko). Značka z Shoptetu je v Shoptete už zapísaná
 * (`manual_off_synced_at` = `now`).
 */
async function markManualOff(tx: ManualOffExecutor, scope: SQL, now: Date, reason: MarkReason, requireSupplier: boolean): Promise<string[]> {
  const rows = await tx
    .select({
      code: variants.code,
      productName: variants.name,
      supplierLink: supplierStock.link,
      supplierAvailabilityText: supplierStock.availabilityText,
      confirmedAt: supplierStock.confirmedAt,
    })
    .from(variants)
    .innerJoin(products, eq(variants.productKey, products.key))
    // Rovnaké JOINy ako `allRestockCandidates` — `supplierStockOfVariant`
    // odkazuje na tieto tabuľky cez `effectiveSupplierLinkSql`.
    .leftJoin(pairingVariantLinks, eq(pairingVariantLinks.code, variants.code))
    .leftJoin(pairingDecisions, eq(pairingDecisions.productKey, products.key))
    .leftJoin(productSupplierLinkOverrides, eq(productSupplierLinkOverrides.productKey, products.key))
    .innerJoin(supplierStock, supplierStockOfVariant)
    // Feed (`soldOutRestockBranch` východiska) — LEFT ako vo výbere kandidátov.
    .leftJoin(shopProductUrl, eq(shopProductUrl.code, variants.code))
    .where(and(scope, restockEligible(now)))
    .orderBy(asc(variants.code), desc(supplierStock.confirmedAt));

  const seen = new Set<string>();
  const withCard = rows.filter((r) => {
    if (seen.has(r.code)) return false;
    seen.add(r.code);
    return true;
  });
  const marked: string[] = withCard.map((r) => r.code);
  if (!requireSupplier) {
    const scoped = await tx
      .select({ code: variants.code })
      .from(variants)
      .leftJoin(pairingDecisions, eq(pairingDecisions.productKey, variants.productKey))
      .where(and(scope, automationScope));
    marked.push(...scoped.map((r) => r.code).filter((code) => !seen.has(code)));
  }
  for (const batch of chunk(marked, BATCH_SIZE)) {
    await tx.update(variants).set({ manualOffAt: now, manualOffSyncedAt: now }).where(and(inArray(variants.code, batch), isNull(variants.manualOffAt)));
  }
  for (const row of withCard) {
    const confirmed = row.confirmedAt === null ? "" : ` (potvrdené ${formatLocalDateTime(row.confirmedAt)})`;
    const what =
      reason === "drop"
        ? `Zásoba v Shoptete klesla na 0 (import katalógu ${formatLocalDateTime(now)})`
        : `Veľkosť bola vypredaná (zásoba 0) už pri nasadení tejto kontroly (import katalógu ${formatLocalDateTime(now)})`;
    await upsertUpozornenie(tx, {
      type: "velkost_vypnuta",
      source: "appka",
      title: `Veľkosť ${row.code} vypnutá, hoci ju dodávateľ má — posúď`,
      details: [
        row.productName,
        `${what}, ale dodávateľ ju v tom čase hlásil ako skladom: „${row.supplierAvailabilityText}"${confirmed}.`,
        "Ak sa má predávať, klikni Vybavené – automatika ju pri najbližšom behu zapne (alebo ju zapni v Shoptete, karta sa potom sama zatvorí). Ak má ostať vypnutá, kartu nechaj otvorenú.",
      ].join("\n"),
      link: row.supplierLink,
      dedupKey: manualOffDedupKey(row.code),
      now,
    });
  }
  return marked;
}

/**
 * Volá sa PO zápise variantov a označení chýbajúcich, v tej istej transakcii:
 * označí ručne vypnuté veľkosti z `changes.dropped` a založí/obnoví im kartu;
 * pri prvom importe po nasadení spraví jednorazové východisko
 * (`applyManualOffBaseline`); zruší značku variantom, ktoré sa znova
 * predávajú (jeden sklad: `sellable`; viac skladov: `changes.raised`) alebo
 * sú už `discontinued`, a ich karty zatvorí.
 */
export async function applyManualOff(
  tx: ManualOffExecutor,
  changes: StockChanges,
  now: Date,
  watch: StockWatch,
): Promise<{ readonly marked: readonly string[]; readonly baseline: readonly string[] | null; readonly cleared: readonly string[] }> {
  const marked: string[] = [];
  // Pokles zásoby NEVYŽADUJE feed (`feedNotInStock`): feed pre porovnávače sa
  // obnovuje raz denne, takže tesne po vypnutí ešte hlási „in stock" — s feedom
  // by sa skutočné ručné vypnutie nezachytilo a po obnove feedu by ho restock
  // zapol. Značka bez feedu je bezpečná: označený variant restock nezapne v
  // žiadnom prípade.
  for (const batch of chunk(changes.dropped, BATCH_SIZE)) {
    marked.push(...(await markManualOff(tx, inArray(variants.code, batch), now, "drop", watch.kind !== "warehouse")));
  }
  const baseline = await applyManualOffBaseline(tx, now, watch);

  const backOnSale =
    watch.kind === "total" ? eq(variants.state, "sellable") : watch.kind === "warehouse" && changes.raised.length > 0 ? inArray(variants.code, [...changes.raised]) : sql`false`;
  const clearedRows = await tx
    .update(variants)
    .set({ manualOffAt: null, manualOffSyncedAt: null })
    .where(
      and(
        isNotNull(variants.manualOffAt),
        or(eq(variants.state, "discontinued"), and(backOnSale, markWrittenBeforeImport(now))),
      ),
    )
    .returning({ code: variants.code });
  const cleared = clearedRows.map((r) => r.code);
  for (const code of cleared) await autoResolveByDedupKey(tx, manualOffDedupKey(code), now);

  return { marked, baseline, cleared };
}

/**
 * Značka, ktorej 0 už je v Shoptete a ktorú tento import mohol vidieť: značka z
 * tlačidla zapísaná stavovým zápisom (`manual_off_synced_at` ≥ `manual_off_at`)
 * a appka nezapísala 0 po začiatku importu (export môže byť starší než zápis).
 * Inak by import zrušil značku, ktorú Shoptet ešte nemá.
 */
function markWrittenBeforeImport(importStartedAt: Date): SQL {
  return and(
    isNotNull(variants.manualOffSyncedAt),
    not(sql`${variants.manualOffSyncedAt} < ${variants.manualOffAt}`),
    or(isNull(variants.appOffWrittenAt), sql`${variants.appOffWrittenAt} < ${importStartedAt}`),
  ) as SQL;
}

/**
 * Jednorazové východisko pri nasadení: veľkosti vypnuté PRED nasadením značky
 * nemajú pokles zásoby, ktorý by import zachytil, a restock by ich po zapnutí
 * zapol. PRVÝ prijatý katalógový import po nasadení (riadok
 * `restock_manual_off_baseline` ešte neexistuje) preto označí každý variant,
 * ktorý by restock v tej chvíli zapol vo vypnutej vetve — pri jednom sklade
 * `out_of_stock` a feed nehlási „in stock" (`soldOutRestockBranch`), pri
 * viacerých 0 v sklade dodávateľov (`switchOnBranch`) — a `restockEligible`.
 * Rovnaká cesta, podmienky aj dedupKey ako bežná značka. Pri viacerých
 * skladoch len vtedy, keď sklad dodávateľov mal už predchádzajúci prijatý
 * export (pri prechode na sklady je nový a prázdny — označil by všetko); bez
 * známeho skladu dodávateľov sa neoznačí nič. Spúšťa sa najviac raz, takže
 * veľkosť, ktorej značku operátor zrušil, už znova neoznačí. Okamih určuje
 * riadok v DB (vložený v tej istej transakcii), nie čas: rollback importu
 * vráti aj riadok, takže východisko sa spraví presne raz, nad prijatým
 * importom.
 */
async function applyManualOffBaseline(tx: ManualOffExecutor, now: Date, watch: StockWatch): Promise<readonly string[] | null> {
  const inserted = await tx
    .insert(restockManualOffBaseline)
    .values({ id: BASELINE_ID, doneAt: now })
    .onConflictDoNothing()
    .returning({ id: restockManualOffBaseline.id });
  if (inserted.length === 0) return null;
  if (watch.kind === "total") return markManualOff(tx, soldOutRestockBranch, now, "baseline", true);
  if (watch.kind === "warehouse" && watch.baseline) return markManualOff(tx, switchOnBranch(`stock:${watch.name}`), now, "baseline", true);
  return [];
}
