// Odvodenie stavu variantu z katalógového exportu Shoptetu.
//
// Od 3. 12. 2026 je obchod riadený ZÁSOBOU (Shoptet: „Nákup do mínusu =
// Nepovoliť – zobraziť produkt"): zákazník kúpi len variant so zásobou > 0 a
// Shoptet zobrazí text dostupnosti podľa zásoby. Platné dostupnosti sú tri
// (`shop-availability/states.ts` — jediný zdroj názvov, zásob a predvolených
// textov). Historické texty („Vypredané", „Predaj výrobku skončil", „Není
// skladem", …) sa v exporte ešte môžu vyskytnúť — pôvodný text sa ukladá
// NEZMENENÝ, stav o predaji však rozhoduje zásoba, text už len o ukončení.
// Pravidlo issue 219 („zásoba nevstupuje do stavu, prázdny text = Skladom")
// je historické — platilo, kým obchod dovoľoval nákup do mínusu.

import { defaultAvailabilityText, isSaleEndedText } from "../shop-availability/states.js";

export type VariantState = "sellable" | "out_of_stock" | "discontinued";

/** Viditeľnosti, pri ktorých produkt v e-shope nikto bežne nekúpi. */
export const HIDDEN_VISIBILITIES: readonly string[] = [
  "hidden",
  "blocked",
  "cashDeskOnly",
  "blockUnregistered",
];

// Shoptet text „Predobjednávka" — produkt, ktorý zákazník smie predobjednať,
// ale u NÁS ešte nie je skladom. Stav (`deriveVariantState`) o ňom rozhoduje
// zásoba ako pri každom inom texte; automatizácia „Vypredané → Skladom" (issue
// 526) ho však sleduje aj vtedy, keď je `sellable`: keď ho dodávateľ potvrdene
// má, zapíše mu zásobu 999999 a pole s predobjednávkovým textom vyprázdni
// (tvar „predáva sa" od rozhodnutia majiteľa 7. 12. 2026, `restock/run.ts`). Aby
// interpretácia tohto reťazca ostala v JEDNOM súbore a nerozišla sa so SQL, `restock/queries.ts` importuje tento zoznam a
// matchuje ho na `variant.availability_text` (LEN na `sellable` riadkoch —
// vypnutý/detailOnly predobjednávkový variant je už `discontinued` resp. mimo
// `visible`, takže sa kotvou `state='sellable'` + `visibility` filtrom vylúči
// zadarmo). Marker je bez diakritiky (ASCII), preto match beží nad
// `lower(...)` textom deterministicky. Slovenský tvar „Predobjednávka" je
// overený v dátach (catalog.md); český „Předobjednávka" (ř ≠ r) je INÝ
// reťazec a `LIKE '%predobjedn%'` ho nechytí — pridaný defenzívne (tento
// obchod nesie aj české texty). Marker nič ZLÉ zapnúť nemôže (zhoduje sa len s
// predobjednávkovým textom), takže je to fail-closed doplnenie pokrytia.
// NEPRÁZDNY tuple: prázdny zoznam by cez `or(...[])=undefined` (drizzle) nechal
// `restock/queries.ts`'s predobjednávkovú vetvu spadnúť na holé `state='sellable'`
// (zapnutie VŠETKÉHO predajného) — typ to znemožní už pri kompilácii, plus tam
// je `?? sql\`false\`` runtime poistka.
export const PREORDER_MARKERS: readonly [string, ...string[]] = ["predobjedn", "předobjedn"];

export interface AvailabilityInput {
  readonly stock: number;
  readonly inStockText: string;
  readonly outOfStockText: string;
}

/**
 * Text, ktorý Shoptet zákazníkovi naozaj zobrazí: pole vybrané podľa zásoby
 * (zásoba > 0 → `availabilityInStock`, inak `availabilityOutOfStock`), a keď je
 * prázdne, PREDVOLENÝ text podľa zásoby („Skladom" / „Momentálne vypredané") —
 * nikdy druhé pole. Príklad z exportu 3. 12. 2026: TX-TS-PZ/L má zásobu 999999,
 * `availabilityInStock` prázdne a `availabilityOutOfStock` „Momentálne
 * vypredané" — web ukazuje „Skladom" (InStock), nie text druhého poľa.
 */
export function effectiveAvailabilityText(input: AvailabilityInput): string {
  const selected = input.stock > 0 ? input.inStockText : input.outOfStockText;
  return selected !== "" ? selected : defaultAvailabilityText(input.stock);
}

export function deriveVariantState(
  input: AvailabilityInput & {
    readonly productVisibility: string;
    // Per-variantný prepínač, NEZÁVISLÝ od `productVisibility` (ten je na
    // úrovni celého produktu) — "0" znamená, že Shoptet vypol PRÁVE TENTO
    // variant jednotlivo (napr. jedna veľkosť z radu). Skutočné hodnoty v
    // exporte: "0", "1", alebo prázdny reťazec (~2 700 jednovariantných
    // produktov ho často vôbec nevypĺňa) — prázdny sa berie ako viditeľný,
    // nikdy ako vypnutý.
    readonly variantVisibility: string;
  },
): VariantState {
  if (HIDDEN_VISIBILITIES.includes(input.productVisibility)) return "discontinued";
  // Jednotlivo vypnutý variant je `discontinued`, NIE `out_of_stock` (issue 219,
  // druhá vlna): skrytá veľkosť je „predaj skončil" (tak ju zapisuje aj
  // stavový zápis z Párovania), nie „došiel tovar". Rozdiel je nosný:
  // `out_of_stock` je vstupom do automatizácie „Vypredané → Skladom", ktorá
  // skrytú veľkosť nikdy nesmie zapnúť. Kontrola je PRED textom aj zásobou.
  if (input.variantVisibility === "0") return "discontinued";
  if (isSaleEndedText(effectiveAvailabilityText(input))) return "discontinued";
  // Obchod riadený zásobou: kúpiť sa dá len variant so zásobou > 0. Výnimka
  // „povoliť mínus" (`negativeAmount` 1, ~124 produktov k 3. 12. 2026) sa
  // pri zásobe 0 kúpiť dá, appka ju zatiaľ vedie ako vypredanú
  // (`.claude/rules/catalog.md`).
  return input.stock > 0 ? "sellable" : "out_of_stock";
}
