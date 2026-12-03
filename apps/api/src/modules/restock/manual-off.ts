// Ručne vypnutá veľkosť (rozhodnutie majiteľa 3. 12. 2026 o ručnom vypnutí): „Vypredané → Skladom" nezapne
// veľkosť, ktorú vypol niekto iný než dodávateľ, a nahlási ju na Upozorneniach.
//
// Signál „kto vypol": katalógový import zistí, že variantu klesla zásoba z > 0
// na <= 0 (nový stav `out_of_stock`). Ak dodávateľ v tom čase mal platné
// potvrdenie dostupnosti `available` (≤ 48 h, tá istá podmienka ako výber
// kandidátov — `supplierConfirmedAvailable`), vypnutie neprišlo od dodávateľa
// → `variant.manual_off_at` + karta „posúď". Ak dodávateľ dostupnosť nemal
// (alebo ju nevedel prečítať), je to vypnutie podľa dodávateľa a restock ho
// zapne ako doteraz. Značka sa zruší (a karta sa sama zatvorí), keď variant
// znova prejde do `sellable` alebo `discontinued` — ručne v Shoptete, restockom
// alebo stavovým zápisom.
//
// Neoznačuje sa:
//  - produkt, ktorý nie je `visible` — restock ho aj tak nezapne (len šum);
//  - produkt s rozhodnutím Párovania „Nie je skladom" / „Už sa nebude
//    predávať" (`pairing_decision.status` unavailable/discontinued) — pokles
//    zásoby je vlastný zápis appky (`run-state-writeback.ts`), nie ručné
//    vypnutie; restock taký variant smie zapnúť ako doteraz.
//
// Prechod sa meria na ZÁSOBE uloženej v DB pred zápisom nového importu, nie na
// stave: prvý import po zmene odvodenia stavu (obchod riadený zásobou,
// 3. 12. 2026) preklasifikuje tisíce variantov bez toho, aby sa v Shoptete
// čokoľvek zmenilo — tie sa nesmú hromadne označiť. Veľkosti vypnuté PRED
// nasadením (pokles zásoby už nikto nezachytí) rieši jednorazové východisko
// `applyManualOffBaseline`.
//
// Beží VNÚTRI transakcie katalógového importu (`catalog/ingest.ts`), takže
// značka aj karta vzniknú alebo zaniknú spolu s importom.

import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, notInArray, or, type SQL } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import {
  pairingDecisions,
  pairingVariantLinks,
  products,
  productSupplierLinkOverrides,
  restockManualOffBaseline,
  supplierStock,
  variants,
} from "../../db/schema.js";
import { getZonedDateParts } from "../../timezone.js";
import { autoResolveByDedupKey, upsertUpozornenie } from "../upozornenia/service.js";
import { SELLABLE_VISIBILITY } from "./constants.js";
import { supplierConfirmedAvailable, supplierStockOfVariant } from "./queries.js";

export type ManualOffExecutor = Pick<Database, "insert" | "select" | "update">;

const BATCH_SIZE = 500;
const BASELINE_ID = "default";

export function manualOffDedupKey(code: string): string {
  return `velkost-vypnuta:${code}`;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function formatLocalDateTime(instant: Date): string {
  const { year, month, day, hour, minute } = getZonedDateParts(instant);
  return `${String(day)}. ${String(month)}. ${String(year)} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/**
 * Volá sa PRED zápisom variantov nového importu: kódy, ktoré nový import
 * odvodil ako `out_of_stock` a v DB mali doteraz zásobu > 0 (a neboli
 * ukončené) — teda zásoba práve klesla na 0.
 */
export async function findStockDrops(
  tx: ManualOffExecutor,
  records: readonly { readonly code: string; readonly state: string }[],
): Promise<readonly string[]> {
  const candidates = records.filter((r) => r.state === "out_of_stock").map((r) => r.code);
  const dropped: string[] = [];
  for (const batch of chunk(candidates, BATCH_SIZE)) {
    const rows = await tx
      .select({ code: variants.code })
      .from(variants)
      .where(and(inArray(variants.code, batch), gt(variants.stock, 0), ne(variants.state, "discontinued")));
    dropped.push(...rows.map((r) => r.code));
  }
  return dropped;
}

type MarkReason = "drop" | "baseline";

/**
 * Označí veľkosti spĺňajúce `scope`, ktoré dodávateľ v čase `now` potvrdene
 * má, a založí/obnoví im kartu. Spoločné podmienky pre bežnú značku aj
 * východisko: produkt `visible`, bez rozhodnutia Párovania unavailable/
 * discontinued, ešte bez značky.
 */
async function markManualOff(tx: ManualOffExecutor, scope: SQL, now: Date, reason: MarkReason): Promise<string[]> {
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
    .where(
      and(
        scope,
        eq(variants.productVisibility, SELLABLE_VISIBILITY),
        isNull(variants.manualOffAt),
        or(isNull(pairingDecisions.status), notInArray(pairingDecisions.status, ["unavailable", "discontinued"])),
        supplierConfirmedAvailable(now),
      ),
    )
    .orderBy(asc(variants.code), desc(supplierStock.confirmedAt));

  const seen = new Set<string>();
  const unique = rows.filter((r) => {
    if (seen.has(r.code)) return false;
    seen.add(r.code);
    return true;
  });
  const marked: string[] = [];
  for (const batch of chunk(unique, BATCH_SIZE)) {
    await tx
      .update(variants)
      .set({ manualOffAt: now })
      .where(and(inArray(variants.code, batch.map((r) => r.code)), isNull(variants.manualOffAt)));

    for (const row of batch) {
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
          "Vypredané → Skladom túto veľkosť sama nezapne. Ak sa má predávať, zapni ju v Shoptete ručne (karta sa potom sama zatvorí); ak bola vypnutá zámerne, označ kartu ako vybavenú.",
        ].join("\n"),
        link: row.supplierLink,
        dedupKey: manualOffDedupKey(row.code),
        now,
      });
      marked.push(row.code);
    }
  }
  return marked;
}

/**
 * Volá sa PO zápise variantov a označení chýbajúcich, v tej istej transakcii:
 * označí ručne vypnuté veľkosti z `droppedCodes` a založí/obnoví im kartu;
 * pri prvom importe po nasadení spraví jednorazové východisko
 * (`applyManualOffBaseline`); zruší značku variantom, ktoré sú znova
 * `sellable` alebo už `discontinued`, a ich karty zatvorí.
 */
export async function applyManualOff(
  tx: ManualOffExecutor,
  droppedCodes: readonly string[],
  now: Date,
): Promise<{ readonly marked: readonly string[]; readonly baseline: readonly string[] | null; readonly cleared: readonly string[] }> {
  const marked: string[] = [];
  for (const batch of chunk(droppedCodes, BATCH_SIZE)) {
    marked.push(...(await markManualOff(tx, inArray(variants.code, batch), now, "drop")));
  }
  const baseline = await applyManualOffBaseline(tx, now);

  const clearedRows = await tx
    .update(variants)
    .set({ manualOffAt: null })
    .where(and(isNotNull(variants.manualOffAt), inArray(variants.state, ["sellable", "discontinued"])))
    .returning({ code: variants.code });
  const cleared = clearedRows.map((r) => r.code);
  for (const code of cleared) await autoResolveByDedupKey(tx, manualOffDedupKey(code), now);

  return { marked, baseline, cleared };
}

/**
 * Jednorazové východisko pri nasadení: veľkosti vypnuté PRED nasadením značky
 * nemajú pokles zásoby, ktorý by import zachytil, a restock by ich po zapnutí
 * zapol. PRVÝ prijatý katalógový import po nasadení (riadok
 * `restock_manual_off_baseline` ešte neexistuje) preto označí každý variant,
 * ktorý je `out_of_stock` (už podľa nového odvodenia zo zásoby — volá sa PO
 * zápise variantov), nechýba z exportu, je na `visible` produkte a dodávateľ
 * ho potvrdene má — rovnaká cesta, podmienky aj dedupKey ako bežná značka.
 * Okamih určuje riadok v DB (vložený v tej istej transakcii), nie čas: rollback
 * importu vráti aj riadok, takže východisko sa spraví presne raz, nad
 * prijatým importom.
 */
async function applyManualOffBaseline(tx: ManualOffExecutor, now: Date): Promise<readonly string[] | null> {
  const inserted = await tx
    .insert(restockManualOffBaseline)
    .values({ id: BASELINE_ID, doneAt: now })
    .onConflictDoNothing()
    .returning({ id: restockManualOffBaseline.id });
  if (inserted.length === 0) return null;
  return markManualOff(tx, and(eq(variants.state, "out_of_stock"), isNull(variants.missingSince)) as SQL, now, "baseline");
}
