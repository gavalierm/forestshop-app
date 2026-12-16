import { and, asc, eq, isNull } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { pairingDecisions, variants } from "../../db/schema.js";
import { record } from "../audit/service.js";
import { isSaleEndedVariant } from "../shop-availability/states.js";
import { clearSizeMark } from "../upozornenia/service.js";

// Ručná značka VEĽKOSTI (rozhodnutie majiteľa 16. 12. 2026): „Dodávateľ nemá"
// = `variant.manual_off_at` (tá istá značka ako ručné vypnutie v Shoptete,
// `restock/manual-off.ts`). Automatika veľkosť so značkou nezapína ani
// nevypína. 0 v sklade dodávateľov (pri jednom sklade `stock`) zapíše
// najbližší stavový zápis (`shoptet-writeback/select-states.ts`, ten istý
// `buildStatesCsv`), kým `manual_off_synced_at` nie je novší než značka.
// „Zrušiť značku" vráti riadenie automatike — tá istá cesta ako „✓ Vybavené"
// na karte `velkost_vypnuta` (`upozornenia/service.ts`'s `clearSizeMark`).

export interface SizeMarkRow {
  readonly code: string;
  readonly sizeLabel: string | null;
  /** Veľkosť má ručnú značku (tlačidlo alebo ručné vypnutie v Shoptete). */
  readonly marked: boolean;
  /** Značka z tlačidla, ktorú stavový zápis do Shoptetu ešte neposlal. */
  readonly markPending: boolean;
  /** Značka z ručného vypnutia v Shoptete (import, `restock/manual-off.ts`), nie z tlačidla:
   * import ju zapíše so `manual_off_synced_at` = `manual_off_at`. */
  readonly markedInShoptet: boolean;
  /** Predaj veľkosti skončil — automatika ani tlačidlo ju nemenia. */
  readonly saleEnded: boolean;
  /** Kusy po skladoch z posledného importu (`null` = jeden sklad). */
  readonly stockByWarehouse: Readonly<Record<string, number>> | null;
  readonly stock: number;
  /** Rozhodnutie produktu „Dodávateľ nemá skladom“ / „Predaj skončil“ — veľkosť
   * potom riadi ono, nie automatika (`restock/queries.ts`'s `automationScope`). */
  readonly productDecision: "unavailable" | "discontinued" | null;
}

export async function listSizeMarks(db: Database, productKey: string): Promise<readonly SizeMarkRow[]> {
  const [decision] = await db.select({ status: pairingDecisions.status }).from(pairingDecisions).where(eq(pairingDecisions.productKey, productKey));
  const productDecision = decision?.status === "unavailable" || decision?.status === "discontinued" ? decision.status : null;
  const rows = await db
    .select({
      code: variants.code,
      sizeLabel: variants.sizeLabel,
      manualOffAt: variants.manualOffAt,
      manualOffSyncedAt: variants.manualOffSyncedAt,
      variantVisibility: variants.variantVisibility,
      availabilityText: variants.availabilityText,
      availabilityInStockText: variants.availabilityInStockText,
      availabilityOutOfStockText: variants.availabilityOutOfStockText,
      stockByWarehouse: variants.stockByWarehouse,
      stock: variants.stock,
    })
    .from(variants)
    .where(and(eq(variants.productKey, productKey), isNull(variants.missingSince)))
    .orderBy(asc(variants.code));
  return rows.map((r) => ({
    code: r.code,
    sizeLabel: r.sizeLabel,
    marked: r.manualOffAt !== null,
    markPending: r.manualOffAt !== null && (r.manualOffSyncedAt === null || r.manualOffSyncedAt < r.manualOffAt),
    markedInShoptet: r.manualOffAt !== null && r.manualOffSyncedAt !== null && r.manualOffSyncedAt.getTime() === r.manualOffAt.getTime(),
    saleEnded: isSaleEndedVariant(r),
    stockByWarehouse: r.stockByWarehouse,
    stock: r.stock,
    productDecision,
  }));
}

export type SetSizeMarkResult = "ok" | "not_found" | "sale_ended";

export interface SetSizeMarkInput {
  readonly productKey: string;
  readonly code: string;
  readonly mark: "off" | "clear";
  readonly actorUserId: string;
  readonly now: Date;
}

/**
 * „Dodávateľ nemá" (`off`) / „Zrušiť značku" (`clear`) pre jednu veľkosť.
 * `code` MUSÍ patriť `productKey` a nesmie chýbať z exportu (rovnaká
 * disciplína ako `variant-links.ts`). Ukončenú veľkosť tlačidlo neoznačí.
 * Už označená veľkosť sa pri `off` nemení (značka z Shoptetu je tam zapísaná).
 * Jedna transakcia: variant sa zamkne (`FOR UPDATE`, pred kartou ako v
 * `clearSizeMark`) a audit sa zapíše LEN pri skutočnej zmene.
 */
export async function setSizeMark(db: Database, input: SetSizeMarkInput): Promise<SetSizeMarkResult> {
  return db.transaction(async (tx) => {
    const [variant] = await tx
      .select({
        productKey: variants.productKey,
        missingSince: variants.missingSince,
        variantVisibility: variants.variantVisibility,
        availabilityText: variants.availabilityText,
        availabilityInStockText: variants.availabilityInStockText,
        availabilityOutOfStockText: variants.availabilityOutOfStockText,
      })
      .from(variants)
      .where(eq(variants.code, input.code))
      .limit(1)
      .for("update");
    if (variant === undefined || variant.productKey !== input.productKey || variant.missingSince !== null) return "not_found";

    let changed: boolean;
    if (input.mark === "clear") {
      changed = await clearSizeMark(tx, { code: input.code, resolvedByUserId: input.actorUserId, now: input.now });
    } else {
      if (isSaleEndedVariant(variant)) return "sale_ended";
      const marked = await tx
        .update(variants)
        .set({ manualOffAt: input.now, manualOffSyncedAt: null })
        .where(and(eq(variants.code, input.code), isNull(variants.manualOffAt)))
        .returning({ code: variants.code });
      changed = marked.length > 0;
    }
    if (changed) {
      await record(tx, {
        at: input.now,
        actorUserId: input.actorUserId,
        action: input.mark === "off" ? "variant.manual_off.set" : "variant.manual_off.cleared",
        entity: "variant",
        entityId: input.code,
        data: { productKey: input.productKey, code: input.code },
      });
    }
    return "ok";
  });
}
