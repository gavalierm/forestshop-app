import { and, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { pairingDecisions, upozornenie, variants } from "../../db/schema.js";
import { autoResolveByDedupKey, SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX, upsertUpozornenie, type UpozornenieExecutor } from "../upozornenia/service.js";

// „Predaj skončil" pri produkte, ktorý má kusy v sklade predajne
// (rozhodnutie majiteľa 16. 12. 2026): appka predajňu nikdy nezapisuje, takže
// predaj skončiť nemôže — zapíše iba 0 v sklade dodávateľov pri všetkých
// veľkostiach, nič neskryje, bez textu a bez `detailOnly`. Rozhodnutie
// ostáva čakajúce a karta v Upozorneniach uvedie veľkosti a kusy. Keď import
// ukáže, že žiadna veľkosť nemá kusy v predajni, najbližší stavový zápis
// Predaj skončil dokončí sám a kartu zatvorí („dokončené po doprodaní").

export interface SaleEndedShopStock {
  readonly productKey: string;
  readonly productName: string;
  /** Posledné uloženie rozhodnutia (`pairing_decision.updated_at`) — od neho sa karta počíta znova. */
  readonly decisionUpdatedAt: Date;
  /** `pieces` `null` = kusy v predajni neznáme (stará hodnota 999999, `SHOP_LEGACY_STOCK_MIN`). */
  readonly sizes: readonly { readonly label: string; readonly pieces: number | null }[];
}

/** Kusy veľkosti v iných skladoch než sklad dodávateľov (len kladné hodnoty — nároky nie sú kusy). */
export function shopPieces(stockByWarehouse: Readonly<Record<string, number>> | null, supplierWarehouse: string): number {
  return Object.entries(stockByWarehouse ?? {})
    .filter(([name, value]) => name !== supplierWarehouse && value > 0)
    .reduce((sum, [, value]) => sum + value, 0);
}

// Staré 999999 v sklade predajne po pridaní skladu dodávateľov (Shoptet pri
// pridaní skladu nechá predvolenému skladu doterajšiu zásobu). Taká hodnota
// nie sú kusy: Predaj skončil ju berie ako „kusy v predajni neznáme" a čaká,
// a jedna karta v Upozorneniach vyzve prepísať ju skutočnými kusmi.
export const SHOP_LEGACY_STOCK_MIN = 100_000;
export const SHOP_LEGACY_STOCK_DEDUP_KEY = "zapis-stavov:predajna-999999";
const SHOP_LEGACY_LISTED = 20;

/** Niektorý sklad okrem skladu dodávateľov (`null` = nenastavený: všetky) má hodnotu ≥ `SHOP_LEGACY_STOCK_MIN`. */
export function hasLegacyShopStock(stockByWarehouse: Readonly<Record<string, number>> | null, supplierWarehouse: string | null): boolean {
  return Object.entries(stockByWarehouse ?? {}).some(([name, value]) => name !== supplierWarehouse && value >= SHOP_LEGACY_STOCK_MIN);
}

/** Kusy v predajni pre kartu Predaj skončil; `null` = neznáme (`hasLegacyShopStock`). */
export function shopPiecesOrUnknown(stockByWarehouse: Readonly<Record<string, number>> | null, supplierWarehouse: string): number | null {
  return hasLegacyShopStock(stockByWarehouse, supplierWarehouse) ? null : shopPieces(stockByWarehouse, supplierWarehouse);
}

/**
 * Volá sa v transakcii PRIJATÉHO katalógového importu (`catalog/ingest.ts`):
 * keď riadky exportu so skladmi majú v sklade predajne hodnotu ≥
 * `SHOP_LEGACY_STOCK_MIN`, založí alebo obnoví JEDNU kartu so zoznamom kódov
 * (prvých 20 a počet); keď také hodnoty nie sú (aj export s jedným skladom),
 * otvorenú kartu zatvorí. Vracia kódy so starou hodnotou.
 */
export async function syncShopLegacyStockCard(
  tx: UpozornenieExecutor,
  records: readonly { readonly code: string; readonly stockByWarehouse: Readonly<Record<string, number>> | null }[],
  supplierWarehouse: string | null,
  now: Date,
): Promise<readonly string[]> {
  const codes = records.filter((r) => hasLegacyShopStock(r.stockByWarehouse, supplierWarehouse)).map((r) => r.code);
  if (codes.length === 0) {
    await autoResolveByDedupKey(tx, SHOP_LEGACY_STOCK_DEDUP_KEY, now);
    return [];
  }
  const more = codes.length > SHOP_LEGACY_LISTED ? ` a ďalších ${String(codes.length - SHOP_LEGACY_LISTED)}` : "";
  await upsertUpozornenie(tx, {
    type: "sklad_dodavatelov",
    source: "appka",
    title: "V sklade predajne sú staré hodnoty 999999, prepíšte ich skutočnými kusmi",
    details: [
      `Veľkosti so zásobou ${String(SHOP_LEGACY_STOCK_MIN)} a viac v sklade predajne (${String(codes.length)}): ${codes.slice(0, SHOP_LEGACY_LISTED).join(", ")}${more}.`,
      "Je to stará hodnota „predáva sa“ spred pridania skladu dodávateľov, nie skutočné kusy. Kým ostane, appka pri Predaj skončil berie kusy v predajni ako neznáme a predaj neukončí.",
      "Prepíšte v Shoptete sklad predajne skutočnými kusmi. Karta sa zatvorí sama po najbližšom importe bez takých hodnôt.",
    ].join("\n"),
    link: null,
    dedupKey: SHOP_LEGACY_STOCK_DEDUP_KEY,
    skipIfResolvedSame: true,
    now,
  });
  return codes;
}

/** Karta „Na predajni sú evidované kusy, over to" (obnoví sa pri každom behu). Vybavenú človekom
 * po poslednom uložení rozhodnutia založí znova len zmena veľkostí alebo kusov
 * (`skipIfResolvedSame`); nové obdobie rozhodnutia (napr. Zrušiť značku a znova
 * Predaj skončil) ju založí vždy. */
export async function raiseSaleEndedShopStockCards(db: Database, pending: readonly SaleEndedShopStock[], now: Date): Promise<void> {
  for (const product of pending) {
    const sizes = product.sizes.map((s) => `${s.label}: ${s.pieces === null ? "kusy v predajni neznáme" : `${String(s.pieces)} ks`}`).join(", ");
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
      skipIfResolvedSame: { since: product.decisionUpdatedAt },
      now,
    });
  }
}

/**
 * Po označení \`productKeys\` ako zapísaných: produkty, ktorým Predaj skončil
 * čakal na doprodanie, a teda sa dokončil až teraz (do logu a výsledku behu).
 * Čakanie dokladá karta „kusy v predajni":
 *  - OTVORENÁ karta bez ohľadu na čas vzniku — vždy patrí k aktuálnemu
 *    rozhodnutiu, lebo karty predchádzajúceho obdobia zatvorí zmena alebo
 *    zrušenie rozhodnutia (`closeProductDecisionCards`); opakované uloženie
 *    toho istého rozhodnutia (posunie `updated_at`) ju tak neskryje;
 *  - vybavená karta založená po poslednom uložení rozhodnutia — dokončenie sa
 *    zaloguje, aj keď kartu niekto medzitým vybavil.
 * Otvorenú kartu zatvorí s poznámkou „dokončené po doprodaní".
 */
export async function completeSaleEndedShopStockCards(db: Database, productKeys: readonly string[], now: Date): Promise<readonly string[]> {
  if (productKeys.length === 0) return [];
  const waited = await db
    .selectDistinct({ productKey: pairingDecisions.productKey })
    .from(pairingDecisions)
    .innerJoin(
      upozornenie,
      and(
        eq(upozornenie.dedupKey, sql`${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX} || ${pairingDecisions.productKey}`),
        or(isNull(upozornenie.resolvedAt), gte(upozornenie.createdAt, pairingDecisions.updatedAt)),
      ),
    )
    .where(and(inArray(pairingDecisions.productKey, [...productKeys]), eq(pairingDecisions.status, "discontinued")));
  const completed = waited.map((row) => row.productKey).sort();
  if (completed.length === 0) return [];
  await db
    .update(upozornenie)
    .set({ resolvedAt: now, details: sql`${upozornenie.details} || ${"\nDokončené po doprodaní: predajňa už kusy nemá, Predaj skončil sa zapísal."}` })
    .where(
      and(
        inArray(
          upozornenie.dedupKey,
          completed.map((key) => `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}${key}`),
        ),
        isNull(upozornenie.resolvedAt),
      ),
    );
  return completed;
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

