import { describe, expect, it } from "vitest";
import { deriveVariantState, effectiveAvailabilityText, type VariantState } from "./availability.js";

describe("effectiveAvailabilityText", () => {
  it("pri kladnom sklade použije text pre skladom", () => {
    expect(
      effectiveAvailabilityText({ stock: 5, inStockText: "Skladom", outOfStockText: "Momentálne vypredané" }),
    ).toBe("Skladom");
  });

  it("pri nulovom a zápornom sklade použije text pre vypredané", () => {
    expect(
      effectiveAvailabilityText({ stock: 0, inStockText: "Skladom", outOfStockText: "Momentálne vypredané" }),
    ).toBe("Momentálne vypredané");
    expect(
      effectiveAvailabilityText({ stock: -1, inStockText: "Skladom", outOfStockText: "Vypredané" }),
    ).toBe("Vypredané");
  });

  // Shoptet pri prázdnom vybranom poli ukáže PREDVOLENÝ text podľa zásoby,
  // nikdy text druhého poľa.
  it("prázdny vybraný text pri nulovom sklade → predvolené „Momentálne vypredané“, nie druhé pole", () => {
    expect(
      effectiveAvailabilityText({ stock: 0, inStockText: "Skladom", outOfStockText: "" }),
    ).toBe("Momentálne vypredané");
  });

  it("prázdny vybraný text pri kladnom sklade → predvolené „Skladom“, nie druhé pole (TX-TS-PZ/L)", () => {
    expect(
      effectiveAvailabilityText({ stock: 999999, inStockText: "", outOfStockText: "Momentálne vypredané" }),
    ).toBe("Skladom");
  });

  it("obidva texty prázdne → predvolený text podľa zásoby", () => {
    expect(effectiveAvailabilityText({ stock: -15, inStockText: "", outOfStockText: "" })).toBe("Momentálne vypredané");
    expect(effectiveAvailabilityText({ stock: 3, inStockText: "", outOfStockText: "" })).toBe("Skladom");
  });
});

describe("deriveVariantState — zásoba riadi predaj, text len ukončenie", () => {
  const cases: readonly [string, number, string, string, string, VariantState][] = [
    // popis prípadu, stock, inStock, outOfStock, productVisibility, očakávaný stav
    // Export 3. 12. 2026: web ukazuje InStock, predtým appka odvodila out_of_stock.
    ["TX-TS-PZ/L — zásoba 999999, prázdny text skladom, druhé pole Momentálne vypredané", 999999, "", "Momentálne vypredané", "visible", "sellable"],
    ["predáva sa — kanonický zápis appky", 999999, "Skladom", "Momentálne vypredané", "visible", "sellable"],
    ["vypredané — kanonický zápis appky", 0, "Skladom", "Momentálne vypredané", "visible", "out_of_stock"],
    ["zásoba 0, oba texty prázdne", 0, "", "", "visible", "out_of_stock"],
    ["40237/M — Skladom pri zápornom sklade", -3, "Skladom", "Skladom", "visible", "out_of_stock"],
    ["4859/46 — Skladom pri kladnom sklade", 5, "Skladom", "Predaj výrobku skončil", "visible", "sellable"],
    ["40287 — detailOnly so zásobou -111", -111, "Skladom", "Skladom", "detailOnly", "out_of_stock"],
    ["detailOnly so zásobou (nie je skrytý)", 4, "Skladom", "Skladom", "detailOnly", "sellable"],
    ["historické „Vypredané“ pri kladnej zásobe — rozhoduje zásoba", 2, "Vypredané", "", "visible", "sellable"],
    ["Predobjednávka pri kladnej zásobe", 1, "Predobjednávka", "", "visible", "sellable"],
    ["278 — Není skladem pri nule", 0, "", "Není skladem", "detailOnly", "out_of_stock"],
    // Rozhodnutie majiteľa 5. 12. 2026: nový tvar ukončeného riadku.
    ["Predaj skončil — nový tvar: zásoba 0, availabilityInStock prázdne", 0, "", "Predaj skončil", "visible", "discontinued"],
    ["Predaj skončil — nový tvar pri detailOnly", 0, "", "Predaj skončil", "detailOnly", "discontinued"],
    ["Predaj skončil pri nule (starý tvar, oba texty)", 0, "Predaj skončil", "Predaj skončil", "visible", "discontinued"],
    ["40237/3XL — historické Predaj výrobku skončil", -11, "Predaj výrobku skončil", "Predaj výrobku skončil", "visible", "discontinued"],
    ["Predaj skončil len v poli pre vypredané, zásoba 0", 0, "Skladom", "Predaj skončil", "visible", "discontinued"],
    ["Predaj skončil len v poli pre vypredané, zásoba > 0 — Shoptet ukáže Skladom", 5, "Skladom", "Predaj skončil", "visible", "sellable"],
    // "hidden" texty zámerne NEobsahujú "skon" a zásoba je kladná — inak by test
    // prešiel aj po odstránení viditeľnosti z HIDDEN_VISIBILITIES.
    ["60035/3XL — hidden", 7, "Skladom", "Skladom", "hidden", "discontinued"],
    ["BR1611 — blocked so Skladom", 7, "Skladom", "Skladom", "blocked", "discontinued"],
    ["cashDeskOnly so Skladom", 7, "Skladom", "Skladom", "cashDeskOnly", "discontinued"],
    ["blockUnregistered so Skladom", 7, "Skladom", "Skladom", "blockUnregistered", "discontinued"],
  ];

  it.each(cases)("%s", (_popis, stock, inStockText, outOfStockText, productVisibility, expected) => {
    expect(
      deriveVariantState({ stock, inStockText, outOfStockText, productVisibility, variantVisibility: "1" }),
    ).toBe(expected);
  });
});

// `variantVisibility` je per-variantný prepínač NEZÁVISLÝ od `productVisibility`
// (ten je na úrovni CELÉHO produktu) — "0" znamená, že TENTO KONKRÉTNY variant bol
// v Shoptete vypnutý jednotlivo. Skutočné pozorované hodnoty v exporte sú "0", "1"
// alebo prázdny reťazec (jednovariantné produkty ho často vôbec nevypĺňajú) —
// prázdny sa berie rovnako ako "1" (viditeľný), nikdy ako vypnutý.
describe("deriveVariantState — variantVisibility vypína JEDNOTLIVÝ variant nezávisle od produktu", () => {
  // Vypnutá veľkosť je „predaj skončil“, nie `out_of_stock` — NIKDY sa nesmie
  // stať kandidátom automatizácie „Vypredané → Skladom“.
  it("variantVisibility '0' zhodí inak predajný variant na ukončený predaj", () => {
    expect(
      deriveVariantState({
        stock: 999999,
        inStockText: "Skladom",
        outOfStockText: "Momentálne vypredané",
        productVisibility: "visible",
        variantVisibility: "0",
      }),
    ).toBe("discontinued");
  });

  it("variantVisibility '1' nechá stav nedotknutý (predajný zostáva predajný)", () => {
    expect(
      deriveVariantState({
        stock: 5,
        inStockText: "Skladom",
        outOfStockText: "",
        productVisibility: "visible",
        variantVisibility: "1",
      }),
    ).toBe("sellable");
  });

  it("prázdny variantVisibility (jednovariantné produkty ho často nevypĺňajú) sa berie ako viditeľný", () => {
    expect(
      deriveVariantState({
        stock: 5,
        inStockText: "Skladom",
        outOfStockText: "",
        productVisibility: "visible",
        variantVisibility: "",
      }),
    ).toBe("sellable");
  });

  it("variantVisibility '0' vedľa iného 'discontinued' signálu (text aj produktová viditeľnosť) nič nemení", () => {
    expect(
      deriveVariantState({
        stock: 0,
        inStockText: "Predaj skončil",
        outOfStockText: "Predaj skončil",
        productVisibility: "visible",
        variantVisibility: "0",
      }),
    ).toBe("discontinued");
    expect(
      deriveVariantState({
        stock: 5,
        inStockText: "Skladom",
        outOfStockText: "",
        productVisibility: "hidden",
        variantVisibility: "0",
      }),
    ).toBe("discontinued");
  });

  // Nulová zásoba NESMIE vypnutý variant stiahnuť späť medzi kandidátov na
  // zapnutie — vypnutie je silnejší signál.
  it("variantVisibility '0' prebíja aj nulovú zásobu s textom Momentálne vypredané", () => {
    expect(
      deriveVariantState({
        stock: 0,
        inStockText: "Skladom",
        outOfStockText: "Momentálne vypredané",
        productVisibility: "visible",
        variantVisibility: "0",
      }),
    ).toBe("discontinued");
  });
});
