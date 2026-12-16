// Jedna mapa stavov produktu v e-shope Forestshop.sk — JEDINÝ zdroj pre
// názvy dostupností, hodnoty zásoby, predvolené texty a tvar riadkov zápisu
// do Shoptetu (`.claude/rules/shoptet-writeback.md`).
//
// Od 3. 12. 2026 je obchod riadený ZÁSOBOU (Shoptet: „Nákup do mínusu =
// Nepovoliť – zobraziť produkt"). Platné dostupnosti v Shoptete sú LEN tri
// (`VALID_AVAILABILITY_NAMES`). Shoptet pri CSV importe s NEZNÁMYM názvom
// dostupnosti založí NOVÚ dostupnosť — preto každý builder CSV, ktorý text
// dostupnosti zapisuje, volá pre KAŽDÝ NEPRÁZDNY text
// `assertWritableAvailabilityText` (fail-closed: radšej nič nenahrať, než
// vyrobiť štvrtú dostupnosť).
//
// Rozhodnutie majiteľa 7. 12. 2026: obchod má predvolené texty dostupnosti v
// globálnom nastavení („Skladom" pri zásobe > 0, „Momentálne vypredané" pri
// nule) a výslovný text v poli riadka ho PREPISUJE. Appka preto texty „Skladom"
// ani „Momentálne vypredané" NIKDY nezapíše (poistka ich odmietne) a pri
// zápise riadka vyprázdni ich starý výslovný tvar (`availabilityTextCleanup`).
// Iný ručný text (napr. „Do 3 dní") nemení a ohlási ho.
//
// Tri stavy, ktoré appka zapisuje:
//  - predáva sa: OBE polia dostupnosti prázdne, zásoba 999999 pri jednom
//    sklade (`stock`); pri viacerých skladoch 1000 v sklade dodávateľov
//    (`stock:<sklad dodávateľov>` — vypínač „dodávateľ má", sklad predajne
//    appka nikdy nezapisuje);
//  - vypredané: zásoba 0, OBE polia prázdne (text prepne Shoptet sám podľa zásoby);
//  - predaj skončil (rozhodnutie majiteľa 5. 12. 2026): zásoba 0,
//    `availabilityOutOfStock` „Predaj skončil" (jediný zapisovaný text),
//    `availabilityInStock` PRÁZDNE (s akýmkoľvek textom).
//    Viditeľnosť variantu (`variantVisibility`) rieši volajúci
//    (`pickVisibleSaleEndedVariant`).
// Prázdne pole Shoptet pri bežnom importe ignoruje — vyprázdni ho iba
// samostatný import `code;<jedno pole dostupnosti>` s voľbou „aplikovať
// prázdne hodnoty" (`buildClearAvailabilityCsv`), po hlavnom importe riadka.
// Čítanie stavu z exportu je `catalog/availability.ts`'s `deriveVariantState`,
// postavené na predvolených textoch a značke ukončenia odtiaľto. Starý tvar
// (oba texty „Predaj skončil", aj historické „Predaj výrobku skončil") sa pri
// čítaní stále berie ako ukončený.

import type { StateStockColumn } from "../shoptet-writeback/csv.js";

export const AVAILABILITY_IN_STOCK = "Skladom";
export const AVAILABILITY_OUT_OF_STOCK = "Momentálne vypredané";
export const AVAILABILITY_SALE_ENDED = "Predaj skončil";

export type AvailabilityName = typeof AVAILABILITY_IN_STOCK | typeof AVAILABILITY_OUT_OF_STOCK | typeof AVAILABILITY_SALE_ENDED;

export const VALID_AVAILABILITY_NAMES: readonly AvailabilityName[] = [
  AVAILABILITY_IN_STOCK,
  AVAILABILITY_OUT_OF_STOCK,
  AVAILABILITY_SALE_ENDED,
];

/** Zásoba produktu, ktorý sa predáva, pri e-shope s JEDNÝM skladom (stĺpec
 * `stock`; obchod ju pri bežných objednávkach nikdy nevyčerpá). */
export const STOCK_IN_STOCK = 999_999;
/** Sklad dodávateľov pri e-shope s viacerými skladmi je vypínač: 1000 =
 * dodávateľ má, 0 = nemá (`stock:<sklad dodávateľov>`). */
export const STOCK_SUPPLIER_HAS = 1_000;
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

// Predvolené texty obchodu (globálne nastavenie Shoptetu). Výslovne zapísané v
// poli riadka by nastavenie prepísali — appka ich nezapisuje a ich starý
// výslovný tvar pri zápise riadka vyprázdni (rozhodnutie majiteľa 7. 12. 2026).
const SHOP_DEFAULT_TEXTS: readonly string[] = [AVAILABILITY_IN_STOCK, AVAILABILITY_OUT_OF_STOCK];

/**
 * Poistka pred zápisom: text dostupnosti, ktorý ide do Shoptetu, MUSÍ byť
 * jeden z troch platných názvov (Shoptet by neznámy názov založil ako novú
 * dostupnosť) a NESMIE byť predvolený text obchodu „Skladom" / „Momentálne
 * vypredané" (rozhodnutie majiteľa 7. 12. 2026) — ostáva tak jediný zapisovaný
 * text „Predaj skončil". Inak vyhodí — builder CSV nič nevyrobí a nič sa nenahrá.
 */
export function assertWritableAvailabilityText(text: string): void {
  if (!(VALID_AVAILABILITY_NAMES as readonly string[]).includes(text)) {
    throw new Error(
      `Neplatný názov dostupnosti „${text}" — Shoptet by ho pri importe založil ako novú dostupnosť. Povolené sú iba: ${VALID_AVAILABILITY_NAMES.join(", ")}.`,
    );
  }
  if (SHOP_DEFAULT_TEXTS.includes(text)) {
    throw new Error(
      `Text dostupnosti „${text}" je predvolený text obchodu — výslovný zápis by prepísal globálne nastavenie Shoptetu (rozhodnutie majiteľa 7. 12. 2026); pole sa nechá prázdne.`,
    );
  }
}

export type ShopWriteState = "selling" | "sold_out" | "sale_ended";

/** Pole dostupnosti riadku v Shoptete (stĺpec CSV importu aj exportu). */
export type AvailabilityField = "availabilityInStock" | "availabilityOutOfStock";
export const AVAILABILITY_FIELDS: readonly AvailabilityField[] = ["availabilityInStock", "availabilityOutOfStock"];

export interface AvailabilityWrite {
  readonly stock: number;
  /** Jediný text, ktorý appka zapisuje (len „predaj skončil"); chýba = stĺpec
   * sa v hlavnom importe neposiela. */
  readonly availabilityOutOfStock?: typeof AVAILABILITY_SALE_ENDED;
}

const WRITES: Readonly<Record<ShopWriteState, AvailabilityWrite>> = {
  selling: { stock: STOCK_IN_STOCK },
  sold_out: { stock: STOCK_OUT_OF_STOCK },
  sale_ended: { stock: STOCK_OUT_OF_STOCK, availabilityOutOfStock: AVAILABILITY_SALE_ENDED },
};

/**
 * Zásoba a jediný zapisovaný text dostupnosti pre zapisovaný stav. Skladový
 * stĺpec (`resolveStateStockColumn`) určuje hodnotu „predáva sa": `stock`
 * (jeden sklad) 999999, `stock:<sklad dodávateľov>` (viac skladov) 1000.
 */
export function availabilityWrite(state: "sold_out" | "sale_ended"): AvailabilityWrite;
export function availabilityWrite(state: ShopWriteState, stockColumn: StateStockColumn): AvailabilityWrite;
export function availabilityWrite(state: ShopWriteState, stockColumn?: StateStockColumn): AvailabilityWrite {
  if (state !== "selling") return WRITES[state];
  if (stockColumn === undefined) throw new Error("availabilityWrite(\"selling\"): chýba skladový stĺpec — hodnota závisí od počtu skladov");
  return stockColumn === "stock" ? WRITES.selling : { stock: STOCK_SUPPLIER_HAS };
}

/** Uložené texty dostupnosti variantu z posledného katalógového importu. */
export interface StoredAvailabilityTexts {
  readonly availabilityInStockText: string;
  readonly availabilityOutOfStockText: string;
}

export interface AvailabilityTextCleanup {
  /** Polia, ktoré treba po hlavnom importe riadka vyprázdniť (`buildClearAvailabilityCsv`). */
  readonly clear: readonly AvailabilityField[];
  /** Polia s iným ručným textom — appka ich nemení a ohlási. */
  readonly custom: readonly AvailabilityField[];
}

/**
 * Čo urobiť s uloženými textami dostupnosti variantu, keď mu appka zapisuje
 * stav `state` (rozhodnutie majiteľa 7. 12. 2026):
 *  - pole, ktoré zapisuje hlavný import („Predaj skončil" v
 *    `availabilityOutOfStock`), ani prázdne pole sa neriešia;
 *  - „predaj skončil": `availabilityInStock` s AKÝMKOĽVEK textom sa vyprázdni;
 *  - inak výslovný text PRESNE „Skladom" alebo „Momentálne vypredané" (v
 *    ktoromkoľvek poli) je starý tvar zápisu → vyprázdni sa;
 *  - iný text (napr. „Do 3 dní") ostáva a ohlási sa.
 */
export function availabilityTextCleanup(state: ShopWriteState, stored: StoredAvailabilityTexts): AvailabilityTextCleanup {
  const write = WRITES[state];
  const clear: AvailabilityField[] = [];
  const custom: AvailabilityField[] = [];
  for (const field of AVAILABILITY_FIELDS) {
    const text = field === "availabilityInStock" ? stored.availabilityInStockText : stored.availabilityOutOfStockText;
    if (text === "") continue;
    if (field === "availabilityOutOfStock" && write.availabilityOutOfStock !== undefined) continue;
    if (state === "sale_ended" || SHOP_DEFAULT_TEXTS.includes(text)) clear.push(field);
    else custom.push(field);
  }
  return { clear, custom };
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
