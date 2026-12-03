// Jedna mapa stavov produktu v e-shope Forestshop.sk — JEDINÝ zdroj pre
// názvy dostupností, hodnoty zásoby, predvolené texty a tvar riadkov zápisu
// do Shoptetu (`.claude/rules/shoptet-writeback.md`).
//
// Od 3. 12. 2026 je obchod riadený ZÁSOBOU (Shoptet: „Nákup do mínusu =
// Nepovoliť – zobraziť produkt"). Platné dostupnosti v Shoptete sú LEN tri
// (`VALID_AVAILABILITY_NAMES`). Shoptet pri CSV importe s NEZNÁMYM názvom
// dostupnosti založí NOVÚ dostupnosť — preto každý builder CSV, ktorý texty
// dostupnosti zapisuje, volá `assertValidAvailabilityName` (fail-closed: radšej
// nič nenahrať, než vyrobiť štvrtú dostupnosť).
//
// Tri stavy, ktoré appka zapisuje:
//  - predáva sa: zásoba 999999, texty Skladom / Momentálne vypredané;
//  - vypredané: zásoba 0, texty rovnaké (text pri nule prepne Shoptet sám);
//  - predaj skončil: zásoba 0, oba texty „Predaj skončil" + viditeľnosť
//    variantu (`variantVisibility`) rieši volajúci (`pickVisibleSaleEndedVariant`).
// Čítanie stavu z exportu je `catalog/availability.ts`'s `deriveVariantState`,
// postavené na predvolených textoch a značke ukončenia odtiaľto.

export const AVAILABILITY_IN_STOCK = "Skladom";
export const AVAILABILITY_OUT_OF_STOCK = "Momentálne vypredané";
export const AVAILABILITY_SALE_ENDED = "Predaj skončil";

export type AvailabilityName = typeof AVAILABILITY_IN_STOCK | typeof AVAILABILITY_OUT_OF_STOCK | typeof AVAILABILITY_SALE_ENDED;

export const VALID_AVAILABILITY_NAMES: readonly AvailabilityName[] = [
  AVAILABILITY_IN_STOCK,
  AVAILABILITY_OUT_OF_STOCK,
  AVAILABILITY_SALE_ENDED,
];

/** Zásoba produktu, ktorý sa predáva (obchod ju pri bežných objednávkach nikdy nevyčerpá). */
export const STOCK_IN_STOCK = 999_999;
/** Zásoba vypredaného aj ukončeného produktu. */
export const STOCK_OUT_OF_STOCK = 0;

/**
 * Text, ktorý Shoptet zobrazí pri PRÁZDNOM poli dostupnosti — vyberá ho podľa
 * zásoby rovnako ako vyplnené polia (zásoba > 0 → „Skladom", inak „Momentálne
 * vypredané"). Nikdy nesiaha po druhom poli.
 */
export function defaultAvailabilityText(stock: number): AvailabilityName {
  return stock > 0 ? AVAILABILITY_IN_STOCK : AVAILABILITY_OUT_OF_STOCK;
}

// „Predaj skončil" aj historické „Predaj výrobku skončil" (starý export) —
// značka bez diakritiky, porovnáva sa nad `toLowerCase()` textom.
const SALE_ENDED_MARKER = "skon";

/** Text dostupnosti hovorí „predaj skončil" (nový aj historický tvar). */
export function isSaleEndedText(text: string): boolean {
  return text.toLowerCase().includes(SALE_ENDED_MARKER);
}

/**
 * Poistka pred zápisom: text dostupnosti, ktorý ide do Shoptetu, MUSÍ byť
 * jeden z troch platných názvov. Inak vyhodí — builder CSV tak nič nevyrobí a
 * nič sa nenahrá (Shoptet by neznámy názov založil ako novú dostupnosť).
 */
export function assertValidAvailabilityName(text: string): void {
  if (!(VALID_AVAILABILITY_NAMES as readonly string[]).includes(text)) {
    throw new Error(
      `Neplatný názov dostupnosti „${text}" — Shoptet by ho pri importe založil ako novú dostupnosť. Povolené sú iba: ${VALID_AVAILABILITY_NAMES.join(", ")}.`,
    );
  }
}

export type ShopWriteState = "selling" | "sold_out" | "sale_ended";

export interface AvailabilityWrite {
  readonly stock: number;
  readonly availabilityInStock: AvailabilityName;
  readonly availabilityOutOfStock: AvailabilityName;
}

const WRITES: Readonly<Record<ShopWriteState, AvailabilityWrite>> = {
  selling: { stock: STOCK_IN_STOCK, availabilityInStock: AVAILABILITY_IN_STOCK, availabilityOutOfStock: AVAILABILITY_OUT_OF_STOCK },
  sold_out: { stock: STOCK_OUT_OF_STOCK, availabilityInStock: AVAILABILITY_IN_STOCK, availabilityOutOfStock: AVAILABILITY_OUT_OF_STOCK },
  sale_ended: { stock: STOCK_OUT_OF_STOCK, availabilityInStock: AVAILABILITY_SALE_ENDED, availabilityOutOfStock: AVAILABILITY_SALE_ENDED },
};

/** Zásoba a oba texty dostupnosti pre zapisovaný stav. */
export function availabilityWrite(state: ShopWriteState): AvailabilityWrite {
  return WRITES[state];
}

// Poradie písmenových veľkostí. „XXL" a „2XL" (podobne 3XL/XXXL) sú tá istá
// veľkosť.
const LETTER_SIZE_RANK: Readonly<Record<string, number>> = {
  XXS: 0,
  "2XS": 0,
  XS: 1,
  S: 2,
  M: 3,
  L: 4,
  XL: 5,
  XXL: 6,
  "2XL": 6,
  XXXL: 7,
  "3XL": 7,
  "4XL": 8,
  "5XL": 9,
  "6XL": 10,
};

const NUMERIC_SIZE_RE = /^\d+(?:[.,]\d+)?$/;

function sizeSortKey(sizeLabel: string | null): readonly [group: number, value: number] {
  const label = (sizeLabel ?? "").trim().toUpperCase();
  if (NUMERIC_SIZE_RE.test(label)) return [0, Number.parseFloat(label.replace(",", "."))];
  const rank = LETTER_SIZE_RANK[label];
  if (rank !== undefined) return [1, rank];
  return [2, 0];
}

/**
 * Produkt, ktorému skončil predaj VŠETKÝCH veľkostí, musí mať PRESNE JEDNU
 * veľkosť viditeľnú (`variantVisibility` 1): všetky skryté = stránka produktu
 * vráti HTTP 404, viac viditeľných = zákazník sa o konci dozvie až pri výbere
 * veľkosti. Viditeľná ostáva stredná z rozsahu: veľkosti sa zoradia (číselné
 * číselne, písmenové XS < S < M < L < XL < XXL/2XL < 3XL < …, ostatné podľa
 * kódu) a vezme sa index `floor((n - 1) / 2)`. Vyhodí pri prázdnom zozname —
 * produkt bez variantu sa nesmie zapisovať vôbec.
 */
export function pickVisibleSaleEndedVariant<T extends { readonly code: string; readonly sizeLabel: string | null }>(
  variants: readonly T[],
): T {
  const sorted = [...variants].sort((a, b) => {
    const [groupA, valueA] = sizeSortKey(a.sizeLabel);
    const [groupB, valueB] = sizeSortKey(b.sizeLabel);
    if (groupA !== groupB) return groupA - groupB;
    if (valueA !== valueB) return valueA - valueB;
    return a.code.localeCompare(b.code, "sk");
  });
  const middle = sorted[Math.floor((sorted.length - 1) / 2)];
  if (middle === undefined) throw new Error("pickVisibleSaleEndedVariant: produkt nemá žiadny variant");
  return middle;
}
