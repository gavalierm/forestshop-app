import { and, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { upozornenie, variants } from "../../db/schema.js";
import { upsertUpozornenie } from "../upozornenia/service.js";

// „Predaj skončil" pri produkte, ktorý má kusy v sklade predajne
// (rozhodnutie majiteľa 16. 12. 2026): appka predajňu nikdy nezapisuje, takže
// predaj skončiť nemôže — zapíše iba 0 v sklade dodávateľov pri všetkých
// veľkostiach, nič neskryje, bez textu a bez `detailOnly`. Rozhodnutie
// ostáva čakajúce a karta v Upozorneniach uvedie veľkosti a kusy. Keď import
// ukáže, že žiadna veľkosť nemá kusy v predajni, najbližší stavový zápis
// Predaj skončil dokončí sám a kartu zatvorí („dokončené po doprodaní").

export const SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX = "predaj-skoncil-kusy:";

export interface SaleEndedShopStock {
  readonly productKey: string;
  readonly productName: string;
  readonly sizes: readonly { readonly label: string; readonly pieces: number }[];
}

/** Kusy veľkosti v iných skladoch než sklad dodávateľov (len kladné hodnoty — nároky nie sú kusy). */
export function shopPieces(stockByWarehouse: Readonly<Record<string, number>> | null, supplierWarehouse: string): number {
  return Object.entries(stockByWarehouse ?? {})
    .filter(([name, value]) => name !== supplierWarehouse && value > 0)
    .reduce((sum, [, value]) => sum + value, 0);
}

/** Karta „Na predajni sú evidované kusy, over to" (znova-ohlásiteľná, obnoví sa pri každom behu). */
export async function raiseSaleEndedShopStockCards(db: Database, pending: readonly SaleEndedShopStock[], now: Date): Promise<void> {
  for (const product of pending) {
    const sizes = product.sizes.map((s) => `${s.label}: ${String(s.pieces)} ks`).join(", ");
    await upsertUpozornenie(db, {
      type: "predaj_skoncil_kusy",
      source: "appka",
      title: `Predaj skončil: ${product.productName} — na predajni sú evidované kusy, over to`,
      details: [
        `Na predajni sú evidované kusy, over to: ${sizes}.`,
        "Appka zapísala iba 0 v sklade dodávateľov pri všetkých veľkostiach. Nič neskryla, text „Predaj skončil“ ani detailOnly nezapísala, lebo predajňa by tovar stále predávala.",
        "Keď sa kusy predajú (import ukáže 0 v predajni), stavový zápis Predaj skončil dokončí sám a túto kartu zatvorí.",
      ].join("\n"),
      link: "/?tab=pairing-review",
      dedupKey: `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}${product.productKey}`,
      now,
    });
  }
}

/**
 * Po označení \`productKeys\` ako zapísaných: otvorené karty „kusy na predajni"
 * týchto produktov zatvorí s poznámkou „dokončené po doprodaní" a vráti kľúče
 * produktov, ktorým Predaj skončil dokončil až teraz (do logu a výsledku behu).
 */
export async function completeSaleEndedShopStockCards(db: Database, productKeys: readonly string[], now: Date): Promise<readonly string[]> {
  if (productKeys.length === 0) return [];
  const closed = await db
    .update(upozornenie)
    .set({ resolvedAt: now, details: sql`${upozornenie.details} || ${"\nDokončené po doprodaní: predajňa už kusy nemá, Predaj skončil sa zapísal."}` })
    .where(
      and(
        inArray(
          upozornenie.dedupKey,
          productKeys.map((key) => `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}${key}`),
        ),
        isNull(upozornenie.resolvedAt),
      ),
    )
    .returning({ dedupKey: upozornenie.dedupKey });
  return closed.flatMap((row) => (row.dedupKey === null ? [] : [row.dedupKey.slice(SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX.length)]));
}

/**
 * Ručné značky veľkostí z tlačidla, ktoré stavový zápis poslal (alebo ktoré
 * netreba posielať — ukončená veľkosť). \`now\` je začiatok behu: značka
 * nastavená počas behu (\`manual_off_at\` > \`now\`) ostane neoznačená a ďalší
 * beh ju pošle znova.
 */
export async function markSizeMarksSynced(db: Database, codes: readonly string[], now: Date): Promise<void> {
  if (codes.length === 0) return;
  await db
    .update(variants)
    .set({ manualOffSyncedAt: now })
    .where(and(inArray(variants.code, [...codes]), isNotNull(variants.manualOffAt), lte(variants.manualOffAt, now)));
}

