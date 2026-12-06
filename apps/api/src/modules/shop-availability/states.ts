// Jedna mapa stavov produktu v e-shope Forestshop.sk — JEDINÝ zdroj pre
// názvy dostupností, hodnoty zásoby, predvolené texty a tvar riadkov zápisu
// do Shoptetu (`.claude/rules/shoptet-writeback.md`).
//
// Od 3. 12. 2026 je obchod riadený ZÁSOBOU (Shoptet: „Nákup do mínusu =
// Nepovoliť – zobraziť produkt"). Platné dostupnosti v Shoptete sú LEN tri
// (`VALID_AVAILABILITY_NAMES`). Shoptet pri CSV importe s NEZNÁMYM názvom
// dostupnosti založí NOVÚ dostupnosť — preto každý builder CSV, ktorý texty
// dostupnosti zapisuje, volá pre KAŽDÝ NEPRÁZDNY text
// `assertValidAvailabilityName` (fail-closed: radšej nič nenahrať, než vyrobiť
// štvrtú dostupnosť).
//
// Tri stavy, ktoré appka zapisuje:
//  - predáva sa: zásoba 999999, texty Skladom / Momentálne vypredané;
//  - vypredané: zásoba 0, texty rovnaké (text pri nule prepne Shoptet sám);
//  - predaj skončil (rozhodnutie majiteľa 5. 12. 2026): zásoba 0,
//    `availabilityOutOfStock` „Predaj skončil", `availabilityInStock` PRÁZDNE.
//    Prázdne pole Shoptet pri bežnom importe ignoruje — vyprázdni ho iba
//    samostatný import `code;availabilityInStock` s voľbou „aplikovať prázdne
//    hodnoty" (`buildClearInStockCsv`, tretia fáza stavového zápisu).
//    Viditeľnosť variantu (`variantVisibility`) rieši volajúci
//    (`pickVisibleSaleEndedVariant`).
// Čítanie stavu z exportu je `catalog/availability.ts`'s `deriveVariantState`,
// postavené na predvolených textoch a značke ukončenia odtiaľto. Starý tvar
// (oba texty „Predaj skončil", aj historické „Predaj výrobku skončil") sa pri
// čítaní stále berie ako ukončený.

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
// značka bez diakritiky, porovnáva sa nad `toLowerCase()` textom (v SQL nad
// `lower(...)`, `restock/queries.ts`'s `noSaleEndedText`).
export const SALE_ENDED_MARKER = "skon";

/** Text dostupnosti hovorí „predaj skončil" (nový aj historický tvar). */
export function isSaleEndedText(text: string): boolean {
  return text.toLowerCase().includes(SALE_ENDED_MARKER);
}

/** Uložené údaje VEĽKOSTI (variantu) z posledného katalógového importu. */
export interface StoredVariantAvailability {
  readonly variantVisibility: string;
  readonly availabilityText: string;
  readonly availabilityInStockText: string;
  readonly availabilityOutOfStockText: string;
}

/**
 * Predaj VEĽKOSTI skončil: skrytá veľkosť (`variantVisibility` "0") alebo
 * KTORÝKOĽVEK uložený text dostupnosti hovorí „predaj skončil" (aj zmiešaný
 * starý tvar). Na rozdiel od `state` nezávisí od viditeľnosti PRODUKTU —
 * vypredaná veľkosť skrytého produktu je `discontinued`, ale ukončená nie je.
 */
export function isSaleEndedVariant(variant: StoredVariantAvailability): boolean {
  return (
    variant.variantVisibility === "0" ||
    [variant.availabilityText, variant.availabilityInStockText, variant.availabilityOutOfStockText].some(isSaleEndedText)
  );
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
  /** Prázdne = pole sa vyprázdni (len „predaj skončil") — NIE v tom istom
   * importe ako ostatné stĺpce, ale samostatným vyprázdňovacím importom
   * (`buildClearInStockCsv`). */
  readonly availabilityInStock: AvailabilityName | "";
  readonly availabilityOutOfStock: AvailabilityName;
}

const WRITES: Readonly<Record<ShopWriteState, AvailabilityWrite>> = {
  selling: { stock: STOCK_IN_STOCK, availabilityInStock: AVAILABILITY_IN_STOCK, availabilityOutOfStock: AVAILABILITY_OUT_OF_STOCK },
  sold_out: { stock: STOCK_OUT_OF_STOCK, availabilityInStock: AVAILABILITY_IN_STOCK, availabilityOutOfStock: AVAILABILITY_OUT_OF_STOCK },
  sale_ended: { stock: STOCK_OUT_OF_STOCK, availabilityInStock: "", availabilityOutOfStock: AVAILABILITY_SALE_ENDED },
};

/** Zásoba a texty dostupnosti pre zapisovaný stav. */
export function availabilityWrite(state: ShopWriteState): AvailabilityWrite {
  return WRITES[state];
}

/** Variant ukončeného produktu, ako ho pozná posledný katalógový import. */
export interface SaleEndedVariantCandidate {
  readonly code: string;
  /** `variantVisibility` z posledného exportu: "0" skrytá, "1" alebo prázdne viditeľná. */
  readonly variantVisibility: string;
  /** Poradie riadku v poslednom exporte Shoptetu (1 = prvý); `null` = variant
   * ešte z importu pred uložením poradia — ide za všetky s poradím. */
  readonly exportRow: number | null;
}

function byExportOrder(a: SaleEndedVariantCandidate, b: SaleEndedVariantCandidate): number {
  if (a.exportRow !== b.exportRow) {
    if (a.exportRow === null) return 1;
    if (b.exportRow === null) return -1;
    return a.exportRow - b.exportRow;
  }
  return a.code.localeCompare(b.code, "sk");
}

/**
 * Produkt, ktorému skončil predaj VŠETKÝCH veľkostí, musí mať PRESNE JEDNU
 * veľkosť viditeľnú (`variantVisibility` 1): všetky skryté = stránka produktu
 * vráti HTTP 404, viac viditeľných = zákazník sa o konci dozvie až pri výbere
 * veľkosti. Rozhodnutie majiteľa 5. 12. 2026: viditeľná ostane tá, ktorá je
 * viditeľná DNES (`variantVisibility` v poslednom exporte nie je "0"); keď je
 * dnes viditeľných viac, prvá z nich v poradí riadkov exportu Shoptetu; keď
 * žiadna, prvá zo všetkých v poradí riadkov exportu. Vyhodí pri prázdnom
 * zozname — produkt bez variantu sa nesmie zapisovať vôbec.
 */
export function pickVisibleSaleEndedVariant<T extends SaleEndedVariantCandidate>(variants: readonly T[]): T {
  const visibleToday = variants.filter((v) => v.variantVisibility !== "0");
  const pool = visibleToday.length > 0 ? visibleToday : variants;
  const picked = [...pool].sort(byExportOrder)[0];
  if (picked === undefined) throw new Error("pickVisibleSaleEndedVariant: produkt nemá žiadny variant");
  return picked;
}
