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
//    (1000 / 0) a človek, takže každý taký pokles je ručné vypnutie (okrem
//    prázdneho skladu dodávateľov, `StockWatch.empty`) — značka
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
// dodávateľov (ručné zapnutie v Shoptete), aj z chýbajúcej hodnoty v DB (značka
// z obdobia jedného skladu); vždy, keď skončí predaj VEĽKOSTI (skrytá veľkosť
// alebo text „Predaj skončil“) alebo variant zo Shoptetu zmizne. Skrytý
// produkt (`discontinued` pre viditeľnosť produktu) značku nezruší. Značka z
// tlačidla, ktorú stavový zápis ešte neposlal (`manual_off_synced_at`), ani značka, ktorej 0 appka
// zapísala po začiatku importu, sa nezruší. Zruší ju aj „✓ Vybavené" na
// karte a tlačidlo „Zrušiť značku" (rozhodnutie majiteľa 6. 12. 2026,
// `upozornenia/service.ts`'s `clearManualOffMark`).
//
// Neoznačuje sa nič, čo automatika aj tak nemení (`automationScope`,
// `restock/queries.ts`). Veľkosti vypnuté PRED nasadením (pokles zásoby už
// nikto nezachytí) rieši jednorazové východisko `applyManualOffBaseline` —
// až pri zapnutej automatike, pri viacerých skladoch až nad nastaveným a
// vyplneným skladom dodávateľov;
// kým neprebehne, automatika nebeží (`restock/run.ts`).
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
import { automationScope, noSaleEndedText, restockEligible, soldOutRestockBranch, supplierStockOfVariant, switchOnBranch, warehouseStockSql } from "./queries.js";

export type ManualOffExecutor = Pick<Database, "delete" | "insert" | "select" | "update">;

/**
 * Čo katalógový import sleduje (`catalog/ingest.ts`):
 *  - `total` — export s jedným stĺpcom `stock` (celková zásoba);
 *  - `warehouse` — export so skladmi a nastaveným skladom dodávateľov, ktorý
 *    export má; `empty` = sklad dodávateľov je prázdny (žiadny riadok
 *    exportu okrem ukončených v ňom nemá kladnú hodnotu — nový sklad s
 *    nulami): poklesy sa neoznačia, východisko neprebehne (alebo znova čaká)
 *    a vznikne karta;
 *  - `none` — export so skladmi bez známeho skladu dodávateľov (nič sa
 *    neoznačí ani nezruší okrem konca predaja veľkosti, východisko čaká).
 */
export type StockWatch =
  | { readonly kind: "total" }
  | { readonly kind: "warehouse"; readonly name: string; readonly empty: boolean }
  | { readonly kind: "none" };

/**
 * `StockWatch` importu so sklady `warehouses` (`null` = jediný `stock`), pri
 * nastavenom sklade dodávateľov `supplierWarehouse` a riadkoch exportu `records`.
 */
export function manualOffWatch(
  warehouses: readonly string[] | null,
  supplierWarehouse: string | null,
  records: readonly ImportedVariant[],
): StockWatch {
  if (warehouses === null) return { kind: "total" };
  if (supplierWarehouse === null || !warehouses.includes(supplierWarehouse)) return { kind: "none" };
  const empty = !records.some((r) => r.state !== "discontinued" && (r.stockByWarehouse?.[supplierWarehouse] ?? 0) > 0);
  return { kind: "warehouse", name: supplierWarehouse, empty };
}

const BATCH_SIZE = 500;
// Riadky `restock_manual_off_baseline`: východisko pri jednom sklade a pri
// viacerých skladoch sú samostatné (druhý sklad sa pridáva až po nasadení).
const BASELINE_ID = "default";
const WAREHOUSE_BASELINE_ID = "warehouse";

export const SUPPLIER_WAREHOUSE_EMPTY_DEDUP_KEY = "zapis-stavov:sklad-dodavatelov-prazdny";

/** Východisko ručných vypnutí pri jednom sklade (`total`) alebo viacerých skladoch (`warehouse`) už prebehlo — až potom smie bežať automatika (`restock/run.ts`). */
export async function isManualOffBaselineDone(db: Pick<Database, "select">, kind: "total" | "warehouse"): Promise<boolean> {
  const [row] = await db
    .select({ id: restockManualOffBaseline.id })
    .from(restockManualOffBaseline)
    .where(eq(restockManualOffBaseline.id, kind === "total" ? BASELINE_ID : WAREHOUSE_BASELINE_ID));
  return row !== undefined;
}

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
  /** Zvýšenie skladu dodávateľov z <= 0 (alebo chýbajúcej hodnoty v DB) na > 0 pri veľkosti so značkou (len viac skladov). */
  readonly raised: readonly string[];
}

export interface ImportedVariant {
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
 * neskôr (export môže byť starší než zápis). Pri prázdnom sklade dodávateľov
 * (`StockWatch.empty`) poklesy nehľadá.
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
  // Prázdny sklad dodávateľov (`StockWatch.empty`) nie je ručné vypnutie
  // všetkého: rovnaká poistka ako pri východisku (`applyManualOffBaseline`).
  const dropCandidates =
    watch.kind === "total"
      ? records.filter((r) => r.state === "out_of_stock").map((r) => r.code)
      : watch.empty
        ? []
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
            // Bez hodnoty skladu dodávateľov v DB (značka z obdobia jedného
            // skladu: NULL alebo chýbajúci kľúč) je kladná hodnota v exporte
            // tiež ručné zapnutie (`warehouseStockSql` ju berie ako 0).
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
 * (`applyManualOffBaseline`, len pri zapnutej automatike `restockEnabled`);
 * zruší značku variantom, ktoré sa znova
 * predávajú (jeden sklad: `sellable`; viac skladov: `changes.raised`), ktorým
 * skončil predaj veľkosti alebo zmizli, a ich karty zatvorí.
 */
export async function applyManualOff(
  tx: ManualOffExecutor,
  changes: StockChanges,
  now: Date,
  watch: StockWatch,
  restockEnabled: boolean,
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
  const baseline = await applyManualOffBaseline(tx, now, watch, restockEnabled);

  // Iba ukončená VEĽKOSŤ (skrytá veľkosť alebo text „Predaj skončil“,
  // `isSaleEndedVariant`). Nie `discontinued` celé: skrytý produkt (hidden,
  // blocked, …) je `discontinued`, ale predaj jeho veľkostí neskončil a značka
  // musí ostať. Variant, ktorý zo Shoptetu dočasne zmizol, si značku tiež
  // ponechá: po návrate by ho inak automatika zapla.
  const saleEnded = or(eq(variants.variantVisibility, "0"), not(noSaleEndedText));
  const backOnSale =
    watch.kind === "total" ? eq(variants.state, "sellable") : watch.kind === "warehouse" && changes.raised.length > 0 ? inArray(variants.code, [...changes.raised]) : sql`false`;
  const clearedRows = await tx
    .update(variants)
    .set({ manualOffAt: null, manualOffSyncedAt: null })
    .where(
      and(
        isNotNull(variants.manualOffAt),
        or(saleEnded, and(backOnSale, markWrittenBeforeImport(now))),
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
 * Jednorazové východisko: veľkosti vypnuté PRED nasadením značky (alebo pred
 * pridaním skladu dodávateľov) nemajú pokles zásoby, ktorý by import
 * zachytil, a restock by ich zapol. Prijatý katalógový import, ktorý riadok
 * `restock_manual_off_baseline` svojho tvaru ešte nenašiel, preto označí
 * každý variant, ktorý by restock v tej chvíli zapol vo vypnutej vetve — pri
 * jednom sklade `out_of_stock` a feed nehlási „in stock"
 * (`soldOutRestockBranch`, riadok `default`), pri viacerých 0 v sklade
 * dodávateľov (`switchOnBranch`, riadok `warehouse`) — a `restockEligible`.
 * Rovnaká cesta, podmienky aj dedupKey ako bežná značka.
 *
 * Pri viacerých skladoch sa riadok vloží (spotrebuje) LEN keď je sklad
 * dodávateľov nastavený, export ho má a NIE JE prázdny (`StockWatch.empty`):
 * nový sklad s nulami by označil všetko, nenastavený by východisko spotreboval
 * naprázdno. Prázdny sklad = karta „Sklad dodávateľov je prázdny" (zatvorí sa
 * sama, keď sklad prestane byť prázdny); automatika pri viacerých skladoch
 * dovtedy nebeží (`isManualOffBaselineDone`). Prázdny sklad aj po východisku
 * riadok `warehouse` zmaže: automatika sa zastaví a po vyplnení sa východisko
 * spraví znova (ručné vypnutia počas prázdneho skladu import nezachytí). Inak
 * sa spúšťa najviac raz, takže veľkosť, ktorej značku operátor zrušil, už
 * znova neoznačí. Okamih určuje riadok v DB (vložený v tej istej
 * transakcii), nie čas: rollback importu
 * vráti aj riadok, takže východisko sa spraví presne raz, nad prijatým
 * importom.
 *
 * Spúšťa sa a spotrebuje LEN pri zapnutej automatike Vypredané → Skladom
 * (`restockEnabled`): východisko chráni iba pred jej zapnutím. Nasadenie s
 * vypnutou automatikou tesne pred pridaním skladu dodávateľov by inak prvým
 * importom s jedným skladom označilo a dalo na karty tisíce veľkostí so
 * zásobou 0. Kým je vypnutá, východisko čaká na prvý import po zapnutí; bežné
 * poklesy zásoby (`findStockChanges`) sa rozpoznávajú aj tak.
 */
async function applyManualOffBaseline(tx: ManualOffExecutor, now: Date, watch: StockWatch, restockEnabled: boolean): Promise<readonly string[] | null> {
  if (watch.kind === "none") return null;
  await syncSupplierWarehouseEmptyCard(tx, watch, now);
  if (watch.kind === "warehouse" && watch.empty) {
    // Sklad dodávateľov sa vyprázdnil aj po východisku: východisko znova čaká,
    // takže automatika nebeží a po vyplnení sa spraví znova.
    await tx.delete(restockManualOffBaseline).where(eq(restockManualOffBaseline.id, WAREHOUSE_BASELINE_ID));
    return null;
  }
  if (!restockEnabled) return null;
  const inserted = await tx
    .insert(restockManualOffBaseline)
    .values({ id: watch.kind === "total" ? BASELINE_ID : WAREHOUSE_BASELINE_ID, doneAt: now })
    .onConflictDoNothing()
    .returning({ id: restockManualOffBaseline.id });
  if (inserted.length === 0) return null;
  // Veľkosť, ktorej 0 zapísala appka (`app_off_written_at`, automatika alebo
  // stavový zápis, napr. zrušené „Dodávateľ nemá skladom"), nie je ručné
  // vypnutie: východisko ju vynechá, inak by ju automatika už nezapla. Ručné
  // vypnutie po zápise appky (človek v Shoptete zapne a znova vypne) zachytí
  // bežný pokles (`findStockChanges`): import so zapnutou veľkosťou posunie
  // `last_seen_at` za `app_off_written_at`, takže ďalší pokles už nie je zápis appky.
  const branch = watch.kind === "total" ? soldOutRestockBranch : switchOnBranch(`stock:${watch.name}`);
  return markManualOff(tx, and(branch, isNull(variants.appOffWrittenAt)) as SQL, now, "baseline", true);
}

/** Karta „Sklad dodávateľov je prázdny" (typ `sklad_dodavatelov`): pri prázdnom sklade ju založí/obnoví, inak zatvorí. */
async function syncSupplierWarehouseEmptyCard(tx: ManualOffExecutor, watch: Exclude<StockWatch, { readonly kind: "none" }>, now: Date): Promise<void> {
  if (watch.kind !== "warehouse" || !watch.empty) {
    await autoResolveByDedupKey(tx, SUPPLIER_WAREHOUSE_EMPTY_DEDUP_KEY, now);
    return;
  }
  await upsertUpozornenie(tx, {
    type: "sklad_dodavatelov",
    source: "appka",
    title: "Sklad dodávateľov je prázdny, pred zapnutím automatiky ho treba vyplniť (1000 pri predávaných veľkostiach)",
    details: [
      `Posledný zoznam produktov zo Shoptetu má v sklade dodávateľov „${watch.name}“ pri všetkých predávaných veľkostiach 0.`,
      "Automatika Vypredané → Skladom pri viacerých skladoch nebeží, kým appka neoznačí veľkosti vypnuté ručne, a to sa dá až nad vyplneným skladom.",
      "V Shoptete vyplňte sklad dodávateľov: 1000 pri predávaných veľkostiach, 0 pri vypnutých. Karta sa zatvorí sama po najbližšom importe s vyplneným skladom.",
    ].join("\n"),
    link: null,
    dedupKey: SUPPLIER_WAREHOUSE_EMPTY_DEDUP_KEY,
    skipIfResolvedSame: true,
    now,
  });
}
