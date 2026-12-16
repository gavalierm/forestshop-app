import { describe, expect, it } from "vitest";
import { deriveVariantState } from "../catalog/availability.js";
import {
  assertWritableAvailabilityText,
  availabilityTextCleanup,
  availabilityWrite,
  pickVisibleSaleEndedVariant,
  type ShopWriteState,
} from "./states.js";

// Round-trip: čo appka zapíše, musí pri ďalšom katalógovom importe prečítať
// ako ten istý stav. Riadok exportu sa skladá presne z toho, čo zápis
// nastavuje (zásoba; pri „predaj skončil" aj `availabilityOutOfStock`), a
// polia, ktoré zápis nenesie, sú prázdne (rozhodnutie majiteľa 7. 12. 2026:
// prázdne pole = predvolený text obchodu; starý výslovný text vyprázdni
// vyprázdňovací import), viditeľnosť variantu podľa toho, ako ju zapisuje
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
    const write = availabilityWrite(state, "stock");
    expect(
      deriveVariantState({
        stock: write.stock,
        inStockText: "",
        outOfStockText: write.availabilityOutOfStock ?? "",
        productVisibility,
        variantVisibility,
      }),
    ).toBe(expected);
  });

  // Rozhodnutie majiteľa 7. 12. 2026: predáva sa a vypredané nesú IBA zásobu
  // (texty dá obchod z globálneho nastavenia), jediný zapisovaný text je
  // „Predaj skončil" (availabilityInStock vyprázdni vyprázdňovací import).
  it("zapisuje presne kanonické hodnoty — bez textov Skladom a Momentálne vypredané", () => {
    expect(availabilityWrite("selling", "stock")).toEqual({ stock: 999999 });
    expect(availabilityWrite("sold_out")).toEqual({ stock: 0 });
    expect(availabilityWrite("sale_ended")).toEqual({ stock: 0, availabilityOutOfStock: "Predaj skončil" });
  });

  // Keď tretia fáza (vyprázdnenie) ešte neprešla, v Shoptete ostáva starý
  // text `availabilityInStock` — pri zásobe 0 sa zobrazí „Predaj skončil".
  it("ukončený riadok pred vyprázdnením availabilityInStock (ostáva Skladom) je tiež ukončený", () => {
    expect(
      deriveVariantState({ stock: 0, inStockText: "Skladom", outOfStockText: "Predaj skončil", productVisibility: "detailOnly", variantVisibility: "1" }),
    ).toBe("discontinued");
  });
});

// Rozhodnutie majiteľa 16. 12. 2026: pri viacerých skladoch je sklad
// dodávateľov vypínač (1000 má / 0 nemá); pri jednom sklade ostáva 999999.
// Rozhoduje skladový stĺpec (`resolveStateStockColumn`).
describe("availabilityWrite podľa skladového stĺpca", () => {
  it("viac skladov: predáva sa = 1000 v sklade dodávateľov, vypredané aj ukončené 0", () => {
    expect(availabilityWrite("selling", "stock:Dodávatelia")).toEqual({ stock: 1000 });
    expect(availabilityWrite("sold_out", "stock:Dodávatelia")).toEqual({ stock: 0 });
    expect(availabilityWrite("sale_ended", "stock:Dodávatelia")).toEqual({ stock: 0, availabilityOutOfStock: "Predaj skončil" });
  });

  it("zásoba 1000 v sklade dodávateľov sa pri importe číta ako predáva sa (súčet aj so zápornou predajňou)", () => {
    const write = availabilityWrite("selling", "stock:Dodávatelia");
    expect(deriveVariantState({ stock: write.stock - 3, inStockText: "", outOfStockText: "", productVisibility: "visible", variantVisibility: "1" })).toBe("sellable");
  });
});

describe("assertWritableAvailabilityText — poistka pred zápisom textu dostupnosti", () => {
  it("prepustí jediný zapisovaný text „Predaj skončil“", () => {
    expect(() => {
      assertWritableAvailabilityText("Predaj skončil");
    }).not.toThrow();
  });

  // Shoptet by neznámy názov založil ako novú dostupnosť.
  it.each(["Vypredané", "Predaj výrobku skončil", "skladom", "Skladom ", ""])("odmietne neplatný názov „%s“", (name) => {
    expect(() => {
      assertWritableAvailabilityText(name);
    }).toThrow(/Neplatný názov dostupnosti/);
  });

  // Rozhodnutie majiteľa 7. 12. 2026: výslovný text by prepísal globálne nastavenie obchodu.
  it.each(["Skladom", "Momentálne vypredané"])("odmietne predvolený text obchodu „%s“", (name) => {
    expect(() => {
      assertWritableAvailabilityText(name);
    }).toThrow(/predvolený text/);
  });
});

// Rozhodnutie majiteľa 7. 12. 2026: výslovný „Skladom" / „Momentálne
// vypredané" je starý tvar zápisu appky a pri zápise riadka sa vyprázdni;
// iný ručný text ostáva a ohlási sa; pri „predaj skončil" sa availabilityInStock
// vyprázdni s AKÝMKOĽVEK textom.
describe("availabilityTextCleanup — ktoré polia vyprázdniť, ktorý ručný text ohlásiť", () => {
  const texts = (availabilityInStockText: string, availabilityOutOfStockText: string): { availabilityInStockText: string; availabilityOutOfStockText: string } => ({
    availabilityInStockText,
    availabilityOutOfStockText,
  });

  it.each(["selling", "sold_out"] as const)("%s: starý tvar Skladom / Momentálne vypredané → vyprázdniť obe polia", (state) => {
    expect(availabilityTextCleanup(state, texts("Skladom", "Momentálne vypredané"))).toEqual({
      clear: ["availabilityInStock", "availabilityOutOfStock"],
      custom: [],
    });
  });

  it.each(["selling", "sold_out"] as const)("%s: text v opačnom poli (Momentálne vypredané v availabilityInStock, Skladom v availabilityOutOfStock) → tiež vyprázdniť", (state) => {
    expect(availabilityTextCleanup(state, texts("Momentálne vypredané", "Skladom"))).toEqual({
      clear: ["availabilityInStock", "availabilityOutOfStock"],
      custom: [],
    });
  });

  it.each(["selling", "sold_out"] as const)("%s: prázdne polia → nič", (state) => {
    expect(availabilityTextCleanup(state, texts("", ""))).toEqual({ clear: [], custom: [] });
  });

  it.each(["selling", "sold_out"] as const)("%s: iný ručný text ostáva a ohlási sa, starý tvar v druhom poli sa vyprázdni", (state) => {
    expect(availabilityTextCleanup(state, texts("Skladom", "Do 3 dní"))).toEqual({
      clear: ["availabilityInStock"],
      custom: ["availabilityOutOfStock"],
    });
    expect(availabilityTextCleanup(state, texts("Do 3 dní", ""))).toEqual({ clear: [], custom: ["availabilityInStock"] });
  });

  it.each(["selling", "sold_out"] as const)("%s: presná zhoda — „Skladom “ s medzerou ani „skladom“ nie sú starý tvar", (state) => {
    expect(availabilityTextCleanup(state, texts("Skladom ", "momentálne vypredané"))).toEqual({
      clear: [],
      custom: ["availabilityInStock", "availabilityOutOfStock"],
    });
  });

  it("sold_out: „Predaj skončil“ sa nevyprázdni (ukončenú veľkosť stavový zápis vynechá), ohlási sa", () => {
    expect(availabilityTextCleanup("sold_out", texts("Predaj skončil", "Momentálne vypredané"))).toEqual({
      clear: ["availabilityOutOfStock"],
      custom: ["availabilityInStock"],
    });
  });

  it("sale_ended: availabilityInStock s AKÝMKOĽVEK textom sa vyprázdni, availabilityOutOfStock zapíše hlavný import", () => {
    for (const inStock of ["Skladom", "Momentálne vypredané", "Predaj skončil", "Do 3 dní"]) {
      expect(availabilityTextCleanup("sale_ended", texts(inStock, "Do 3 dní"))).toEqual({ clear: ["availabilityInStock"], custom: [] });
    }
    expect(availabilityTextCleanup("sale_ended", texts("", "Momentálne vypredané"))).toEqual({ clear: [], custom: [] });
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
