import { sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { variants } from "../../db/schema.js";
import type { VariantRecord } from "./map-row.js";

/**
 * Zápis jednej dávky variantov katalógového importu (`ingest.ts`, v jeho
 * transakcii): nové varianty vloží, existujúce prepíše hodnotami z exportu a
 * označí ako videné v snapshote `snapshotId`. Vyčlenené z `ingest.ts` kvôli
 * eslint `max-lines: 400`, kód je nezmenený.
 */
export async function upsertVariantBatch(
  tx: Pick<Database, "insert">,
  batch: readonly VariantRecord[],
  snapshotId: string,
  now: Date,
): Promise<void> {
  await tx
    .insert(variants)
    .values(
      batch.map((record) => ({
        // Polia sa vypisujú EXPLICITNE, nie `...record` (minor, review
        // task-5-fix-1) — `record.supplier`/`record.internalNote`
        // patria stĺpcu `product`, nie `variant`; predtým to fungovalo
        // len preto, že ORM neznáme kľúče ticho zahodí.
        code: record.code,
        productKey: record.productKey,
        guid: record.guid,
        sizeLabel: record.sizeLabel,
        pairCode: record.pairCode,
        externalCode: record.externalCode,
        name: record.name,
        currency: record.currency,
        price: record.price,
        standardPrice: record.standardPrice,
        purchasePrice: record.purchasePrice,
        actionPrice: record.actionPrice,
        actionFrom: record.actionFrom,
        actionUntil: record.actionUntil,
        percentVat: record.percentVat,
        includingVat: record.includingVat,
        stock: record.stock,
        stockByWarehouse: record.stockByWarehouse,
        availabilityInStockText: record.availabilityInStockText,
        availabilityOutOfStockText: record.availabilityOutOfStockText,
        availabilityText: record.availabilityText,
        productVisibility: record.productVisibility,
        // surová viditeľnosť a poradie riadku — výber viditeľnej veľkosti ukončeného produktu
        variantVisibility: record.variantVisibility,
        exportRow: record.exportRow,
        state: record.state,
        firstSeenAt: now,
        lastSeenAt: now,
        lastSeenSnapshotId: snapshotId,
        missingSince: null,
      })),
    )
    .onConflictDoUpdate({
      target: variants.code,
      set: {
        productKey: sql`excluded.product_key`,
        guid: sql`excluded.guid`,
        sizeLabel: sql`excluded.size_label`,
        pairCode: sql`excluded.pair_code`,
        externalCode: sql`excluded.external_code`,
        name: sql`excluded.name`,
        currency: sql`excluded.currency`,
        price: sql`excluded.price`,
        standardPrice: sql`excluded.standard_price`,
        purchasePrice: sql`excluded.purchase_price`,
        actionPrice: sql`excluded.action_price`,
        actionFrom: sql`excluded.action_from`,
        actionUntil: sql`excluded.action_until`,
        percentVat: sql`excluded.percent_vat`,
        includingVat: sql`excluded.including_vat`,
        stock: sql`excluded.stock`,
        stockByWarehouse: sql`excluded.stock_by_warehouse`,
        availabilityInStockText: sql`excluded.availability_in_stock_text`,
        availabilityOutOfStockText: sql`excluded.availability_out_of_stock_text`,
        availabilityText: sql`excluded.availability_text`,
        productVisibility: sql`excluded.product_visibility`,
        variantVisibility: sql`excluded.variant_visibility`,
        exportRow: sql`excluded.export_row`,
        state: sql`excluded.state`,
        lastSeenAt: now,
        lastSeenSnapshotId: snapshotId,
        // Variant, ktorý sa vrátil, prestáva chýbať.
        missingSince: null,
      },
    });
}
