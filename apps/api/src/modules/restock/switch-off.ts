// Automatika po veľkostiach pri e-shope s VIACERÝMI skladmi (rozhodnutie
// majiteľa 16. 12. 2026): sklad dodávateľov je vypínač — web dodávateľa „má"
// → 1000, „nemá" → 0, „nevie" (chyba, 404, nečitateľné, nepotvrdené) → nič.
// Zapínanie je `queries.ts` (`switchOnBranch`); tu je VYPÍNANIE a karty pre
// veľkosti, ktoré automatika nezmení pre ručnú značku.
//
// Vypínanie má tie isté poistky ako zapínanie: potvrdenie dodávateľa nie
// staršie než 48 h (`CONFIRMATION_MAX_AGE_HOURS`), strop `MAX_PER_RUN` na beh,
// feed (keď Shoptetov feed hlási „out of stock" pre veľkosť, ktorú vedieme so
// zásobou v sklade dodávateľov, naše údaje sú podozrivé a nevypína sa) a
// spoločný `automationScope` (viditeľný produkt, nechýba z exportu, bez
// ručnej značky, bez textu „Predaj skončil", bez rozhodnutia Párovania
// „Dodávateľ nemá skladom" / „Predaj skončil"). Pri JEDNOM sklade sa
// nevypína nič: jediný stĺpec `stock` je zároveň predajňa a appka do predajne
// nezapisuje.

import { and, asc, desc, eq, gt, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { pairingDecisions, pairingVariantLinks, products, productSupplierLinkOverrides, shopProductUrl, supplierStock, variants } from "../../db/schema.js";
import { FEED_OUT_OF_STOCK } from "../catalog/feed-cross-check.js";
import type { StateStockColumn } from "../shoptet-writeback/csv.js";
import { supplierWarehouseOfColumn } from "../shoptet-writeback/supplier-warehouse.js";
import { upsertUpozornenie } from "../upozornenia/service.js";
import { CONFIRMATION_MAX_AGE_HOURS, MAX_PER_RUN, SELLABLE_VISIBILITY } from "./constants.js";
import { formatLocalDateTime, manualOffDedupKey, productMarkDedupKey } from "./manual-off.js";
import { automationScope, noSaleEndedText, supplierConfirmedAvailable, supplierStockOfVariant, warehouseStockSql } from "./queries.js";

export interface SwitchOffCandidate {
  readonly variantCode: string;
  readonly pairCode: string | null;
  readonly productName: string;
  readonly supplierLink: string;
  readonly supplierAvailabilityText: string;
  readonly confirmedAt: Date;
}

/** Dodávateľ potvrdene NEMÁ: úspešná kontrola, `unavailable`, potvrdenie ≤ 48 h. */
function supplierConfirmedUnavailable(now: Date): SQL {
  const oldestAcceptable = new Date(now.getTime() - CONFIRMATION_MAX_AGE_HOURS * 3_600_000);
  return and(
    eq(supplierStock.ok, true),
    eq(supplierStock.availability, "unavailable"),
    sql`${supplierStock.confirmedAt} is not null`,
    sql`${supplierStock.confirmedAt} >= ${oldestAcceptable}`,
    sql`${supplierStock.confirmedAt} <= ${now}`,
  ) as SQL;
}

// Feed (issue 226) ako poistka vypínania: „out of stock" pri veľkosti so
// zásobou v sklade dodávateľov je rozpor. Chýbajúci riadok feedu nie je rozpor.
const feedNotOutOfStock: SQL = or(isNull(shopProductUrl.availability), ne(shopProductUrl.availability, FEED_OUT_OF_STOCK)) as SQL;

/**
 * Veľkosti, ktorým automatika zapíše 0 do skladu dodávateľov: majú tam zásobu,
 * dodávateľ ich potvrdene nemá a `automationScope`. Prázdne pri jednom sklade.
 */
export async function selectSwitchOffCandidates(
  db: Database,
  now: Date,
  column: StateStockColumn,
  limit = MAX_PER_RUN,
): Promise<{ readonly picked: readonly SwitchOffCandidate[]; readonly overLimit: number }> {
  const warehouse = supplierWarehouseOfColumn(column);
  if (warehouse === null) return { picked: [], overLimit: 0 };
  const rows = await db
    .select({
      variantCode: variants.code,
      pairCode: variants.pairCode,
      productName: variants.name,
      supplierLink: supplierStock.link,
      supplierAvailabilityText: supplierStock.availabilityText,
      confirmedAt: supplierStock.confirmedAt,
    })
    .from(variants)
    .innerJoin(products, eq(variants.productKey, products.key))
    // Rovnaké JOINy ako výber kandidátov na zapnutie (`supplierStockOfVariant`).
    .leftJoin(pairingVariantLinks, eq(pairingVariantLinks.code, variants.code))
    .leftJoin(pairingDecisions, eq(pairingDecisions.productKey, products.key))
    .leftJoin(productSupplierLinkOverrides, eq(productSupplierLinkOverrides.productKey, products.key))
    .innerJoin(supplierStock, supplierStockOfVariant)
    .leftJoin(shopProductUrl, eq(shopProductUrl.code, variants.code))
    .where(
      and(
        gt(warehouseStockSql(warehouse), 0),
        ne(variants.state, "discontinued"),
        feedNotOutOfStock,
        automationScope,
        supplierConfirmedUnavailable(now),
      ),
    )
    .orderBy(asc(supplierStock.confirmedAt), asc(variants.code));
  const seen = new Set<string>();
  const unique: SwitchOffCandidate[] = [];
  for (const row of rows) {
    if (seen.has(row.variantCode) || row.confirmedAt === null) continue;
    seen.add(row.variantCode);
    unique.push({ ...row, confirmedAt: row.confirmedAt });
  }
  return { picked: unique.slice(0, limit), overLimit: Math.max(0, unique.length - limit) };
}

/**
 * Ručná značka má prednosť pred automatikou: veľkosť s ručnou značkou
 * (`variant.manual_off_at` — tlačidlo „Dodávateľ nemá" alebo ručné vypnutie v
 * Shoptete) a produkt s rozhodnutím „Dodávateľ nemá skladom" automatika
 * nezapne, ani keď ich dodávateľ znova má. Ukáže to v Upozorneniach (typ
 * `velkost_vypnuta`); „✓ Vybavené" na karte značku zruší (= „Zrušiť značku")
 * a automatika veľkosť pri najbližšom behu zapne. Ukončenú veľkosť ani
 * produkt s „Predaj skončil" automatika nemení, preto karty nedostanú.
 * Vracia kódy veľkostí a kľúče produktov, ktorým karta vznikla alebo sa obnovila.
 */
export async function raiseMarkedSupplierHasCards(
  db: Database,
  now: Date,
): Promise<{ readonly sizes: readonly string[]; readonly products: readonly string[] }> {
  const rows = await db
    .select({
      code: variants.code,
      sizeLabel: variants.sizeLabel,
      productKey: variants.productKey,
      productName: variants.name,
      manualOffAt: variants.manualOffAt,
      decision: pairingDecisions.status,
      supplierLink: supplierStock.link,
      supplierAvailabilityText: supplierStock.availabilityText,
      confirmedAt: supplierStock.confirmedAt,
    })
    .from(variants)
    .innerJoin(products, eq(variants.productKey, products.key))
    .leftJoin(pairingVariantLinks, eq(pairingVariantLinks.code, variants.code))
    .leftJoin(pairingDecisions, eq(pairingDecisions.productKey, products.key))
    .leftJoin(productSupplierLinkOverrides, eq(productSupplierLinkOverrides.productKey, products.key))
    .innerJoin(supplierStock, supplierStockOfVariant)
    .where(
      and(
        eq(variants.productVisibility, SELLABLE_VISIBILITY),
        isNull(variants.missingSince),
        ne(variants.state, "discontinued"),
        noSaleEndedText,
        supplierConfirmedAvailable(now),
        or(
          eq(pairingDecisions.status, "unavailable"),
          and(isNotNull(variants.manualOffAt), or(isNull(pairingDecisions.status), ne(pairingDecisions.status, "discontinued"))),
        ),
      ),
    )
    .orderBy(asc(variants.code), desc(supplierStock.confirmedAt));

  const sizes: string[] = [];
  const productSizes = new Map<string, { readonly name: string; readonly link: string; readonly labels: string[] }>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.code)) continue;
    seen.add(row.code);
    const confirmed = row.confirmedAt === null ? "" : ` (potvrdené ${formatLocalDateTime(row.confirmedAt)})`;
    if (row.decision === "unavailable") {
      const entry = productSizes.get(row.productKey) ?? { name: row.productName, link: row.supplierLink, labels: [] };
      entry.labels.push(row.sizeLabel ?? row.code);
      productSizes.set(row.productKey, entry);
      continue;
    }
    await upsertUpozornenie(db, {
      type: "velkost_vypnuta",
      source: "appka",
      title: `Veľkosť ${row.code} vypnutá, hoci ju dodávateľ má — posúď`,
      details: [
        row.productName,
        `Veľkosť má ručnú značku „Dodávateľ nemá" (alebo bola ručne vypnutá v Shoptete), ale dodávateľ ju znova hlási ako skladom: „${row.supplierAvailabilityText}"${confirmed}. Automatika ju preto nezapne.`,
        "Ak sa má predávať, klikni Vybavené (zruší značku) – automatika ju pri najbližšom behu zapne. Ak má ostať vypnutá, kartu nechaj otvorenú.",
      ].join("\n"),
      link: row.supplierLink,
      dedupKey: manualOffDedupKey(row.code),
      now,
    });
    sizes.push(row.code);
  }
  for (const [productKey, entry] of productSizes) {
    await upsertUpozornenie(db, {
      type: "velkost_vypnuta",
      source: "appka",
      title: `${entry.name}: dodávateľ ho znova má, hoci je označený „Dodávateľ nemá skladom" — posúď`,
      details: [
        `Dodávateľ hlási skladom veľkosti: ${entry.labels.join(", ")}. Automatika ich nezapne, kým má produkt v Párovaní značku „Dodávateľ nemá skladom".`,
        "Ak sa má predávať, klikni Vybavené (zruší značku produktu) – automatika veľkosti pri najbližšom behu zapne. Ak má ostať vypnutý, kartu nechaj otvorenú.",
      ].join("\n"),
      link: entry.link,
      dedupKey: productMarkDedupKey(productKey),
      now,
    });
  }
  return { sizes, products: [...productSizes.keys()] };
}
