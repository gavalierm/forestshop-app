import { describe, expect, it } from "vitest";
import { availabilityWrite } from "../shop-availability/states.js";
import {
  buildClearAvailabilityCsv,
  buildRestockCsv,
  buildStatesCsv,
  buildWritebackCsv,
  dedupeStateRowsByCode,
  dedupeWritebackRowsByCode,
  groupStateRowsByColumns,
} from "./csv.js";

describe("buildWritebackCsv", () => {
  it("has the canonical Shoptet import header + BOM + CRLF + ';' delimiter", () => {
    const csv = buildWritebackCsv([{ code: "123/S", pairCode: "456", internalNote: "https://dodavatel.example/x" }]);
    const text = csv.toString("utf8");
    expect(text.charCodeAt(0)).toBe(0xfeff); // BOM
    const withoutBom = text.slice(1);
    const lines = withoutBom.split("\r\n");
    expect(lines[0]).toBe("code;pairCode;internalNote");
    expect(lines[1]).toBe("123/S;456;https://dodavatel.example/x");
    // trailing CRLF leaves one empty element at the end
    expect(lines.at(-1)).toBe("");
  });

  it("emits ONE row per given variant — caller decides which variants (one per product's variants)", () => {
    const csv = buildWritebackCsv([
      { code: "A/S", pairCode: "1", internalNote: "https://x.example/a" },
      { code: "A/M", pairCode: "2", internalNote: "https://x.example/a" },
      { code: "B/S", pairCode: "", internalNote: "https://x.example/b" },
    ]);
    const rows = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(rows).toEqual([
      "code;pairCode;internalNote",
      "A/S;1;https://x.example/a",
      "A/M;2;https://x.example/a",
      "B/S;;https://x.example/b",
    ]);
  });

  it("throws on an empty row list — never upload a file that changes nothing", () => {
    expect(() => buildWritebackCsv([])).toThrow(/žiadne riadky/i);
  });

  it("quotes a value that itself contains the delimiter or a double quote", () => {
    const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: 'note; with "quotes"' }]);
    const rows = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(rows[1]).toBe('A;;"note; with ""quotes"""');
  });

  // issue 153: CSV-injection ochrana — KAŽDÁ bunka (nielen `internalNote`,
  // ktoré prechádza cez URL-tvarovú validáciu, ale aj `code`/`pairCode`,
  // ktoré prichádzajú z katalógového importu bez akejkoľvek inej kontroly)
  // začínajúca znakom vzorca sa neutralizuje priamo pri zápise CSV
  // (`formula-guard.ts`'s `csvSafe`, rovnaký mechanizmus ako referenčná
  // appka's `_csv_safe`).
  it("neutralizuje bunku začínajúcu znakom vzorca v KTOROMKOĽVEK stĺpci (CSV-injection ochrana)", () => {
    const csv = buildWritebackCsv([{ code: "=SUM(A1:A9)", pairCode: "+1", internalNote: "-2+3" }]);
    const rows = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(rows[1]).toBe("'=SUM(A1:A9);'+1;'-2+3");
  });

  it("neutralizácia vzorca funguje aj SÚČASNE s uvodzovaním kvôli oddeľovaču", () => {
    const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "=cmd|'/c calc'!A1;X" }]);
    const rows = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(rows[1]).toBe(`A;;"'=cmd|'/c calc'!A1;X"`);
  });
});

const SELLING = availabilityWrite("selling", "stock");
const SOLD_OUT = availabilityWrite("sold_out");
const SALE_ENDED = availabilityWrite("sale_ended");

// Obchod riadený zásobou (3. 12. 2026): „predáva sa" = zásoba 999999.
// Rozhodnutie majiteľa 7. 12. 2026: texty dostupnosti sa nezapisujú (obchod
// ich má v globálnom nastavení). `productVisibility` sa nezapisuje.
describe("buildRestockCsv", () => {
  it("zapisuje kanonický riadok „predáva sa“ — IBA code;pairCode;stock, žiadne texty ani productVisibility", () => {
    const csv = buildRestockCsv([{ code: "A1", pairCode: "77", ...SELLING }], "stock");
    const lines = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(lines).toEqual(["code;pairCode;stock", "A1;77;999999"]);
  });

  it("odmietne prázdny zoznam — prázdny import do Shoptetu sa nikdy nenahráva", () => {
    expect(() => buildRestockCsv([], "stock")).toThrow(/žiadne riadky/);
  });

  it("odmietne neceločíselnú zásobu", () => {
    expect(() => buildRestockCsv([{ code: "A1", pairCode: "77", stock: 1.5 }], "stock")).toThrow(/Neplatná zásoba/);
  });
});

// issue 387 E7: stavový writeback — samostatný import (nikdy kombinovaný s
// linkovým `buildWritebackCsv` vyššie). Riadok nesie LEN stĺpce, ktoré pre
// daný produkt meníme (prázdna hodnota by v Shoptete existujúcu vymazala).
describe("buildStatesCsv", () => {
  // Rozhodnutie majiteľa 7. 12. 2026: vypredané = IBA zásoba 0, text prepne Shoptet sám.
  it("„Nie je skladom“: vypredané = IBA code;pairCode;stock (0), BEZ textov aj productVisibility + BOM + CRLF", () => {
    const csv = buildStatesCsv([{ productKey: "P", code: "123/S", pairCode: "456", ...SOLD_OUT }], "stock");
    const text = csv.toString("utf8");
    expect(text.charCodeAt(0)).toBe(0xfeff);
    const lines = text.slice(1).split("\r\n");
    expect(lines[0]).toBe("code;pairCode;stock");
    expect(lines[1]).toBe("123/S;456;0");
    expect(lines.at(-1)).toBe("");
  });

  // Rozhodnutie majiteľa 5. 12. 2026: availabilityInStock sa v tomto importe
  // NEPOSIELA (prázdnu bunku by Shoptet ignoroval) — vyprázdni ho vyprázdňovací import.
  it("„Už sa nebude predávať“: zásoba 0 + Predaj skončil BEZ availabilityInStock, variantVisibility a productVisibility=detailOnly", () => {
    const csv = buildStatesCsv([
      { productKey: "P", code: "B/S", pairCode: "77", ...SALE_ENDED, productVisibility: "detailOnly", variantVisibility: "0" },
      { productKey: "P", code: "B/M", pairCode: "77", ...SALE_ENDED, productVisibility: "detailOnly", variantVisibility: "1" },
    ], "stock");
    const rows = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(rows).toEqual([
      "code;pairCode;productVisibility;variantVisibility;stock;availabilityOutOfStock",
      "B/S;77;detailOnly;0;0;Predaj skončil",
      "B/M;77;detailOnly;1;0;Predaj skončil",
    ]);
  });

  it("prázdny availabilityOutOfStock odmietne — prázdne pole vyprázdňuje iba buildClearAvailabilityCsv", () => {
    expect(() => buildStatesCsv([{ productKey: "P", code: "A", pairCode: "", stock: 0, availabilityOutOfStock: "" }], "stock")).toThrow(
      /Neplatný názov dostupnosti/,
    );
  });

  // Rozhodnutie majiteľa 7. 12. 2026: appka nikdy nezapíše text Skladom ani Momentálne vypredané.
  it.each(["Skladom", "Momentálne vypredané"])("odmietne zápis predvoleného textu „%s“", (text) => {
    expect(() => buildStatesCsv([{ productKey: "P", code: "A", pairCode: "", stock: 0, availabilityOutOfStock: text }], "stock")).toThrow(/predvolený text/);
  });

  it("odmietne riadky s rôznymi stĺpcami v jednom súbore (jedna hlavička)", () => {
    expect(() =>
      buildStatesCsv([
        { productKey: "P1", code: "A", pairCode: "", ...SOLD_OUT },
        { productKey: "P2", code: "B", pairCode: "7", ...SALE_ENDED, variantVisibility: "1" },
      ], "stock"),
    ).toThrow(/rôznymi stĺpcami/);
  });

  it("odmietne neplatný názov dostupnosti — poistka proti založeniu novej dostupnosti", () => {
    expect(() =>
      buildStatesCsv([{ productKey: "P", code: "A", pairCode: "", stock: 0, availabilityOutOfStock: "Vypredané" }], "stock"),
    ).toThrow(/Neplatný názov dostupnosti/);
  });

  it("odmietne prázdny zoznam — prázdny import do Shoptetu sa nikdy nenahráva", () => {
    expect(() => buildStatesCsv([], "stock")).toThrow(/žiadne riadky/i);
  });

  // issue 153: rovnaká CSV-injection ochrana ako `buildWritebackCsv` —
  // `code`/`pairCode` prichádzajú z katalógového importu bez inej kontroly.
  it("neutralizuje bunku začínajúcu znakom vzorca v KTOROMKOĽVEK stĺpci", () => {
    const csv = buildStatesCsv([{ productKey: "P", code: "=SUM(A1:A9)", pairCode: "+1", ...SOLD_OUT }], "stock");
    const rows = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(rows[1]).toBe("'=SUM(A1:A9);'+1;0");
  });

  // Dedup podľa `code`, PRVÝ vyhráva — stará appka's zákon
  // (`import_builder.py`'s `state_rows`/`link_rows`: Shoptet aborduje celý
  // import na duplicitnom kóde). V tejto appke je `variants.code` DB
  // primárny kľúč, takže skutočný duplikát je štrukturálne nedosiahnuteľný
  // pri korektnom volajúcom — táto funkcia je obranná vrstva navyše.
  it("dedupuje podľa 'code' — prvý výskyt vyhráva, druhý sa zahodí", () => {
    const csv = buildStatesCsv([
      { productKey: "P", code: "DUP", pairCode: "1", ...SOLD_OUT },
      { productKey: "P", code: "DUP", pairCode: "2", ...SOLD_OUT },
      { productKey: "P", code: "OK", pairCode: "3", ...SOLD_OUT },
    ], "stock");
    const rows = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(rows).toEqual([
      "code;pairCode;stock",
      "DUP;1;0",
      "OK;3;0",
    ]);
  });
});

// Vyprázdňovací import (rozhodnutie majiteľa 5. a 7. 12. 2026) — import s
// applyEmptyValues 1 smie niesť IBA code a JEDEN stĺpec dostupnosti s prázdnymi
// hodnotami (inak by vymazal aj iné polia). Dve polia = dva samostatné importy.
describe("buildClearAvailabilityCsv", () => {
  it.each(["availabilityInStock", "availabilityOutOfStock"] as const)("hlavička code;%s, prázdne bunky + BOM + CRLF, dedup podľa kódu", (column) => {
    const csv = buildClearAvailabilityCsv(column, [
      { code: "B/S", [column]: "" },
      { code: "B/M", [column]: "" },
      { code: "B/S", [column]: "" },
    ]);
    const text = csv.toString("utf8");
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1).split("\r\n")).toEqual([`code;${column}`, "B/S;", "B/M;", ""]);
  });

  it.each(["availabilityInStock", "availabilityOutOfStock"] as const)("neprázdnu hodnotu v %s odmietne", (column) => {
    expect(() => buildClearAvailabilityCsv(column, [{ code: "B/S", [column]: "Skladom" }])).toThrow(/musí byť prázdne/);
  });

  it("iný stĺpec (navyše, namiesto, druhý stĺpec dostupnosti) odmietne", () => {
    expect(() => buildClearAvailabilityCsv("availabilityInStock", [{ code: "B/S", availabilityInStock: "", availabilityOutOfStock: "" }])).toThrow(
      /povolené sú iba stĺpce/,
    );
    expect(() => buildClearAvailabilityCsv("availabilityInStock", [{ code: "B/S", availabilityOutOfStock: "" }])).toThrow(/povolené sú iba stĺpce/);
    expect(() => buildClearAvailabilityCsv("availabilityOutOfStock", [{ code: "B/S", availabilityInStock: "" }])).toThrow(/povolené sú iba stĺpce/);
    expect(() => buildClearAvailabilityCsv("availabilityOutOfStock", [{ code: "B/S", pairCode: "7", availabilityOutOfStock: "" }])).toThrow(
      /povolené sú iba stĺpce/,
    );
  });

  it("iný stĺpec ako parameter (napr. stock, seoTitle) odmietne — vyprázdniť sa smie iba pole dostupnosti", () => {
    for (const column of ["stock", "seoTitle", "code"]) {
      // @ts-expect-error — za behu musí poistka platiť aj pri obídení typu
      expect(() => buildClearAvailabilityCsv(column, [{ code: "B/S", [column]: "" }])).toThrow(/iba pole dostupnosti/);
    }
  });

  it("riadok bez kódu a prázdny zoznam odmietne", () => {
    expect(() => buildClearAvailabilityCsv("availabilityInStock", [{ code: "", availabilityInStock: "" }])).toThrow(/bez kódu/);
    expect(() => buildClearAvailabilityCsv("availabilityOutOfStock", [])).toThrow(/žiadne riadky/);
  });

  it("neutralizuje kód začínajúci znakom vzorca", () => {
    const rows = buildClearAvailabilityCsv("availabilityOutOfStock", [{ code: "=X", availabilityOutOfStock: "" }]).toString("utf8").slice(1).split("\r\n");
    expect(rows[1]).toBe("'=X;");
  });
});

describe("groupStateRowsByColumns", () => {
  it("rozdelí riadky podľa sady stĺpcov, poradie podľa prvého výskytu", () => {
    const a = { productKey: "P1", code: "A", pairCode: "", ...SOLD_OUT };
    const b = { productKey: "P2", code: "B/S", pairCode: "7", ...SALE_ENDED, productVisibility: "detailOnly" as const, variantVisibility: "1" as const };
    const c = { productKey: "P3", code: "C/S", pairCode: "8", ...SALE_ENDED, variantVisibility: "1" as const };
    const d = { productKey: "P4", code: "D", pairCode: "", ...SOLD_OUT };
    expect(groupStateRowsByColumns([a, b, c, d])).toEqual([[a, d], [b], [c]]);
  });
});

// Dva sklady: Shoptet zapíše starý `stock` do PREDVOLENÉHO skladu = predajne,
// takže stavový import smie zapísať zásobu len do `stock:<sklad dodávateľov>`.
describe("buildStatesCsv — e-shop s viacerými skladmi", () => {
  it("zapíše zásobu 0 do stock:<sklad dodávateľov> a nikdy do stock", () => {
    const csv = buildStatesCsv([{ productKey: "P", code: "A", pairCode: "1", ...SOLD_OUT }], "stock:Dodávatelia");
    const lines = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(lines[0]).toBe("code;pairCode;stock:Dodávatelia");
    expect(lines[0]?.split(";")).not.toContain("stock");
    expect(lines[1]).toBe("A;1;0");
  });

  it("ponechá presný názov skladu s medzerou a diakritikou", () => {
    const csv = buildStatesCsv(
      [{ productKey: "P", code: "B", pairCode: "", ...SALE_ENDED, productVisibility: "detailOnly" }],
      "stock:Predvolený sklad",
    );
    const lines = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(lines).toEqual(["code;pairCode;productVisibility;stock:Predvolený sklad;availabilityOutOfStock", "B;;detailOnly;0;Predaj skončil"]);
  });

  it("odmietne skladový stĺpec bez názvu skladu", () => {
    expect(() => buildStatesCsv([{ productKey: "P", code: "C", pairCode: "", ...SOLD_OUT }], "stock:")).toThrow(/neplatný skladový stĺpec/);
  });
});

// Restock ide rovnako ako stavový zápis: pri viacerých skladoch zásoba LEN do
// `stock:<sklad dodávateľov>`, nikdy do `stock` (predajňa).
describe("buildRestockCsv — e-shop s viacerými skladmi", () => {
  // Rozhodnutie majiteľa 16. 12. 2026: sklad dodávateľov je vypínač — „predáva
  // sa" = 1000, vypnutie automatikou = 0 v tom istom súbore.
  it("zapíše zásobu do stock:<sklad dodávateľov> a nikdy do stock: predáva sa 1000, vypnutie 0", () => {
    const column = "stock:Dodávatelia" as const;
    const csv = buildRestockCsv(
      [
        { code: "A1", pairCode: "77", ...availabilityWrite("selling", column) },
        { code: "A2", pairCode: "77", ...availabilityWrite("sold_out") },
      ],
      column,
    );
    const lines = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(lines).toEqual(["code;pairCode;stock:Dodávatelia", "A1;77;1000", "A2;77;0"]);
  });

  it("odmietne skladový stĺpec bez názvu skladu", () => {
    expect(() => buildRestockCsv([{ code: "A1", pairCode: "77", ...SELLING }], "stock:")).toThrow(/neplatný skladový stĺpec/);
  });
});

describe("linkový import nikdy nezapisuje zásobu", () => {
  const isStockColumn = (column: string): boolean => column === "stock" || column.startsWith("stock:") || column.startsWith("stockLocation");

  it("hlavička buildWritebackCsv nemá žiadny skladový stĺpec", () => {
    const header = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "https://x.example/a" }]).toString("utf8").slice(1).split("\r\n")[0] ?? "";
    expect(header.split(";").filter(isStockColumn)).toEqual([]);
  });
});

describe("dedupeWritebackRowsByCode (issue 423)", () => {
  it("necháva neduplicitné riadky bezo zmeny (rovnaké poradie)", () => {
    const rows = [
      { code: "A", pairCode: "", internalNote: "https://a.example/x" },
      { code: "B", pairCode: "", internalNote: "https://b.example/x" },
    ];
    expect(dedupeWritebackRowsByCode(rows)).toEqual(rows);
  });

  it("zachová PRVÝ výskyt kódu — per-veľkosť link (dáva sa prvý) vyhrá nad produktovým override", () => {
    const rows = [
      { code: "X/L", pairCode: "1", internalNote: "https://dodavatel.example/velkost-L" }, // per-veľkosť (prvý)
      { code: "X/L", pairCode: "1", internalNote: "https://dodavatel.example/produkt" }, // produktový override
    ];
    expect(dedupeWritebackRowsByCode(rows)).toEqual([
      { code: "X/L", pairCode: "1", internalNote: "https://dodavatel.example/velkost-L" },
    ]);
  });

  it("je no-op pre prázdny zoznam", () => {
    expect(dedupeWritebackRowsByCode([])).toEqual([]);
  });
});

describe("dedupeStateRowsByCode", () => {
  it("necháva neduplicitné riadky bezo zmeny (rovnaký poradie)", () => {
    const rows = [
      { productKey: "P", code: "A", pairCode: "", ...SOLD_OUT },
      { productKey: "P", code: "B", pairCode: "", ...SOLD_OUT },
    ];
    expect(dedupeStateRowsByCode(rows)).toEqual(rows);
  });

  it("zahodí KAŽDÝ ďalší výskyt toho istého 'code', zachová prvý", () => {
    const first = { productKey: "P", code: "X", pairCode: "1", ...SOLD_OUT };
    const rows = [first, { ...first, pairCode: "2" }, { ...first, pairCode: "3" }];
    expect(dedupeStateRowsByCode(rows)).toEqual([first]);
  });

  it("je no-op pre prázdny zoznam", () => {
    expect(dedupeStateRowsByCode([])).toEqual([]);
  });
});
