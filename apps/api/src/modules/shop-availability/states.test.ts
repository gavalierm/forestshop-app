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
// nastavuje (zásoba + texty; pri „predaj skončil" je `availabilityInStock`
// po tretej fáze prázdne), viditeľnosť variantu podľa toho, ako ju zapisuje
// stavový zápis z Párovania (ukončená veľkosť 0, jediná viditeľná 1).
describe("round-trip zápis → import", () => {
  const cases: readonly [ShopWriteState, string, string, string][] = [
    // zapisovaný stav, productVisibility, variantVisibility, očakávaný `state`
    ["selling", "visible", "1", "sellable"],
    ["sold_out", "visible", "1", "out_of_stock"],
    ["sale_ended", "visible", "0", "discontinued"],
    ["sale_ended", "detailOnly", "0", "discontinued"],
    // jediná viditeľná ukončená veľkosť — aj tak musí byť „predaj skončil"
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
    // Rozhodnutie majiteľa 5. 12. 2026: availabilityInStock PRÁZDNE (nie „Predaj skončil").
    expect(availabilityWrite("sale_ended")).toEqual({ stock: 0, availabilityInStock: "", availabilityOutOfStock: "Predaj skončil" });
  });

  // Keď tretia fáza (vyprázdnenie) ešte neprešla, v Shoptete ostáva starý
  // text `availabilityInStock` — pri zásobe 0 sa zobrazí „Predaj skončil".
  it("ukončený riadok pred vyprázdnením availabilityInStock (ostáva Skladom) je tiež ukončený", () => {
    expect(
      deriveVariantState({ stock: 0, inStockText: "Skladom", outOfStockText: "Predaj skončil", productVisibility: "detailOnly", variantVisibility: "1" }),
    ).toBe("discontinued");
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

// Rozhodnutie majiteľa 5. 12. 2026: viditeľná ostane veľkosť viditeľná DNES;
// pri viacerých alebo žiadnej prvá v poradí riadkov exportu. Veľkosť ani kód
// o výbere nerozhodujú (stredná veľkosť sa už nepoužíva).
describe("pickVisibleSaleEndedVariant — viditeľná dnes, inak prvá v poradí exportu", () => {
  const v = (code: string, variantVisibility: string, exportRow: number | null): { code: string; variantVisibility: string; exportRow: number | null } => ({
    code,
    variantVisibility,
    exportRow,
  });

  it("jediná dnes viditeľná veľkosť ostane, aj keď nie je prvá ani stredná", () => {
    const picked = pickVisibleSaleEndedVariant([v("P/S", "0", 1), v("P/M", "0", 2), v("P/L", "0", 3), v("P/XL", "1", 4)]);
    expect(picked.code).toBe("P/XL");
  });

  it("prázdny variantVisibility je viditeľná veľkosť", () => {
    expect(pickVisibleSaleEndedVariant([v("P/S", "0", 1), v("P/M", "", 2)]).code).toBe("P/M");
  });

  it("viac viditeľných dnes → prvá z nich podľa poradia riadkov exportu (nie podľa kódu ani veľkosti)", () => {
    const picked = pickVisibleSaleEndedVariant([v("P/L", "1", 7), v("P/S", "0", 3), v("P/XL", "1", 5), v("P/M", "", 6)]);
    expect(picked.code).toBe("P/XL");
  });

  it("žiadna viditeľná dnes → prvá zo všetkých podľa poradia riadkov exportu", () => {
    const picked = pickVisibleSaleEndedVariant([v("P/S", "0", 12), v("P/XL", "0", 10), v("P/M", "0", 11)]);
    expect(picked.code).toBe("P/XL");
  });

  it("variant bez uloženého poradia (import pred novým stĺpcom) ide za tie s poradím, medzi sebou podľa kódu", () => {
    expect(pickVisibleSaleEndedVariant([v("P/A", "0", null), v("P/B", "0", 4)]).code).toBe("P/B");
    expect(pickVisibleSaleEndedVariant([v("P/B", "0", null), v("P/A", "0", null)]).code).toBe("P/A");
  });

  it("jediný variant je ten viditeľný", () => {
    expect(pickVisibleSaleEndedVariant([v("40287", "0", 1)]).code).toBe("40287");
  });

  it("prázdny zoznam vyhodí — produkt bez variantu sa nezapisuje", () => {
    expect(() => pickVisibleSaleEndedVariant([])).toThrow();
  });
});
