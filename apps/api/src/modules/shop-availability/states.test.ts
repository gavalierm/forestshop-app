import { describe, expect, it } from "vitest";
import { deriveVariantState } from "../catalog/availability.js";
import {
  assertValidAvailabilityName,
  availabilityWrite,
  pickVisibleSaleEndedVariant,
  type ShopWriteState,
} from "./states.js";

// Round-trip: čo appka zapíše, musí pri ďalšom katalógovom importe prečítať
// ako ten istý stav. Riadok exportu sa skladá presne z toho, čo zápis
// nastavuje (zásoba + oba texty), viditeľnosť variantu podľa toho, ako ju
// zapisuje stavový zápis z Párovania (ukončená veľkosť 0, stredná 1).
describe("round-trip zápis → import", () => {
  const cases: readonly [ShopWriteState, string, string, string][] = [
    // zapisovaný stav, productVisibility, variantVisibility, očakávaný `state`
    ["selling", "visible", "1", "sellable"],
    ["sold_out", "visible", "1", "out_of_stock"],
    ["sale_ended", "visible", "0", "discontinued"],
    ["sale_ended", "detailOnly", "0", "discontinued"],
    // stredná ukončená veľkosť ostáva viditeľná — aj tak musí byť „predaj skončil"
    ["sale_ended", "detailOnly", "1", "discontinued"],
  ];

  it.each(cases)("%s (%s, variantVisibility %s) → %s", (state, productVisibility, variantVisibility, expected) => {
    const write = availabilityWrite(state);
    expect(
      deriveVariantState({
        stock: write.stock,
        inStockText: write.availabilityInStock,
        outOfStockText: write.availabilityOutOfStock,
        productVisibility,
        variantVisibility,
      }),
    ).toBe(expected);
  });

  it("zapisuje presne kanonické hodnoty", () => {
    expect(availabilityWrite("selling")).toEqual({ stock: 999999, availabilityInStock: "Skladom", availabilityOutOfStock: "Momentálne vypredané" });
    expect(availabilityWrite("sold_out")).toEqual({ stock: 0, availabilityInStock: "Skladom", availabilityOutOfStock: "Momentálne vypredané" });
    expect(availabilityWrite("sale_ended")).toEqual({ stock: 0, availabilityInStock: "Predaj skončil", availabilityOutOfStock: "Predaj skončil" });
  });
});

describe("assertValidAvailabilityName — poistka proti založeniu novej dostupnosti", () => {
  it.each(["Skladom", "Momentálne vypredané", "Predaj skončil"])("prepustí platný názov „%s“", (name) => {
    expect(() => {
      assertValidAvailabilityName(name);
    }).not.toThrow();
  });

  it.each(["Vypredané", "Predaj výrobku skončil", "skladom", "Skladom ", ""])("odmietne neplatný názov „%s“", (name) => {
    expect(() => {
      assertValidAvailabilityName(name);
    }).toThrow(/Neplatný názov dostupnosti/);
  });
});

describe("pickVisibleSaleEndedVariant — stredná veľkosť z rozsahu", () => {
  const v = (code: string, sizeLabel: string | null): { code: string; sizeLabel: string | null } => ({ code, sizeLabel });

  it("písmenové veľkosti podľa XS < S < M < L < XL < XXL < 3XL, nie abecedne", () => {
    const picked = pickVisibleSaleEndedVariant([v("P/XL", "XL"), v("P/S", "S"), v("P/3XL", "3XL"), v("P/M", "M"), v("P/L", "L")]);
    // S, M, L, XL, 3XL → index floor(4/2) = 2 → L
    expect(picked.code).toBe("P/L");
  });

  it("párny počet berie nižšiu z dvoch stredných (floor((n-1)/2))", () => {
    expect(pickVisibleSaleEndedVariant([v("P/M", "M"), v("P/S", "S"), v("P/XL", "XL"), v("P/L", "L")]).code).toBe("P/M");
  });

  it("číselné veľkosti číselne, nie ako text (46 < 48 < … < 102)", () => {
    const picked = pickVisibleSaleEndedVariant([v("4859/102", "102"), v("4859/46", "46"), v("4859/50", "50"), v("4859/48", "48"), v("4859/58", "58")]);
    // 46, 48, 50, 58, 102 → index 2 → 50
    expect(picked.code).toBe("4859/50");
  });

  it("XXL a 2XL sú tá istá veľkosť medzi XL a 3XL", () => {
    expect(pickVisibleSaleEndedVariant([v("P/3XL", "3XL"), v("P/2XL", "2XL"), v("P/XL", "XL")]).code).toBe("P/2XL");
  });

  it("neznáme veľkosti podľa kódu", () => {
    expect(pickVisibleSaleEndedVariant([v("P/S-M", "S-M"), v("P/L-X", "L-X"), v("P/XXL-3XL", "XXL-3XL")]).code).toBe("P/S-M");
  });

  it("jediný variant (aj bez veľkosti) je ten viditeľný", () => {
    expect(pickVisibleSaleEndedVariant([v("40287", null)]).code).toBe("40287");
  });

  it("prázdny zoznam vyhodí — produkt bez variantu sa nezapisuje", () => {
    expect(() => pickVisibleSaleEndedVariant([])).toThrow();
  });
});
