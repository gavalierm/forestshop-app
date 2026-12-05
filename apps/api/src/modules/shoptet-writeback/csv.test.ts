import { describe, expect, it } from "vitest";
import { availabilityWrite } from "../shop-availability/states.js";
import {
  buildClearInStockCsv,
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

const SELLING = availabilityWrite("selling");
const SOLD_OUT = availabilityWrite("sold_out");
const SALE_ENDED = availabilityWrite("sale_ended");

// Obchod riadený zásobou (3. 12. 2026): „predáva sa" = zásoba 999999 +
// Skladom / Momentálne vypredané. `productVisibility` sa nezapisuje.
describe("buildRestockCsv", () => {
  it("zapisuje kanonický riadok „predáva sa“ a nič iné (žiadne productVisibility)", () => {
    const csv = buildRestockCsv([{ code: "A1", pairCode: "77", ...SELLING }]);
    const lines = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(lines[0]).toBe("code;pairCode;stock;availabilityInStock;availabilityOutOfStock");
    expect(lines[1]).toBe("A1;77;999999;Skladom;Momentálne vypredané");
  });

  it("odmietne prázdny zoznam — prázdny import do Shoptetu sa nikdy nenahráva", () => {
    expect(() => buildRestockCsv([])).toThrow(/žiadne riadky/);
  });

  // Shoptet by neznámy názov založil ako NOVÚ dostupnosť — fail-closed.
  it("odmietne neplatný názov dostupnosti (napr. starý „Vypredané“) a nič nevyrobí", () => {
    expect(() =>
      buildRestockCsv([
        { code: "A1", pairCode: "77", ...SELLING },
        { code: "A2", pairCode: "77", stock: 999999, availabilityInStock: "Skladom", availabilityOutOfStock: "Vypredané" },
      ]),
    ).toThrow(/Neplatný názov dostupnosti/);
  });
});

// issue 387 E7: stavový writeback — samostatný import (nikdy kombinovaný s
// linkovým `buildWritebackCsv` vyššie). Riadok nesie LEN stĺpce, ktoré pre
// daný produkt meníme (prázdna hodnota by v Shoptete existujúcu vymazala).
describe("buildStatesCsv", () => {
  it("„Nie je skladom“: vypredané (0 + Skladom/Momentálne vypredané), BEZ productVisibility + BOM + CRLF", () => {
    const csv = buildStatesCsv([{ productKey: "P", code: "123/S", pairCode: "456", status: "unavailable", ...SOLD_OUT }]);
    const text = csv.toString("utf8");
    expect(text.charCodeAt(0)).toBe(0xfeff);
    const lines = text.slice(1).split("\r\n");
    expect(lines[0]).toBe("code;pairCode;stock;availabilityInStock;availabilityOutOfStock");
    expect(lines[1]).toBe("123/S;456;0;Skladom;Momentálne vypredané");
    expect(lines.at(-1)).toBe("");
  });

  // Rozhodnutie majiteľa 5. 12. 2026: availabilityInStock sa v tomto importe
  // NEPOSIELA (prázdnu bunku by Shoptet ignoroval) — vyprázdni ho tretia fáza.
  it("„Už sa nebude predávať“: zásoba 0 + Predaj skončil BEZ availabilityInStock, variantVisibility a productVisibility=detailOnly", () => {
    const csv = buildStatesCsv([
      { productKey: "P", code: "B/S", pairCode: "77", status: "discontinued", ...SALE_ENDED, productVisibility: "detailOnly", variantVisibility: "0" },
      { productKey: "P", code: "B/M", pairCode: "77", status: "discontinued", ...SALE_ENDED, productVisibility: "detailOnly", variantVisibility: "1" },
    ]);
    const rows = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(rows).toEqual([
      "code;pairCode;productVisibility;variantVisibility;stock;availabilityOutOfStock",
      "B/S;77;detailOnly;0;0;Predaj skončil",
      "B/M;77;detailOnly;1;0;Predaj skončil",
    ]);
  });

  it("prázdny availabilityOutOfStock odmietne — prázdny text smie byť len availabilityInStock (a ten sa vynechá)", () => {
    expect(() =>
      buildStatesCsv([{ productKey: "P", code: "A", pairCode: "", status: "discontinued", stock: 0, availabilityInStock: "", availabilityOutOfStock: "" }]),
    ).toThrow(/Neplatný názov dostupnosti/);
  });

  it("odmietne riadky s rôznymi stĺpcami v jednom súbore (jedna hlavička)", () => {
    expect(() =>
      buildStatesCsv([
        { productKey: "P1", code: "A", pairCode: "", status: "unavailable", ...SOLD_OUT },
        { productKey: "P2", code: "B", pairCode: "7", status: "discontinued", ...SALE_ENDED, variantVisibility: "1" },
      ]),
    ).toThrow(/rôznymi stĺpcami/);
  });

  it("odmietne neplatný názov dostupnosti — poistka proti založeniu novej dostupnosti", () => {
    expect(() =>
      buildStatesCsv([{ productKey: "P", code: "A", pairCode: "", status: "unavailable", stock: 0, availabilityInStock: "Skladom", availabilityOutOfStock: "Vypredané" }]),
    ).toThrow(/Neplatný názov dostupnosti/);
  });

  it("odmietne prázdny zoznam — prázdny import do Shoptetu sa nikdy nenahráva", () => {
    expect(() => buildStatesCsv([])).toThrow(/žiadne riadky/i);
  });

  // issue 153: rovnaká CSV-injection ochrana ako `buildWritebackCsv` —
  // `code`/`pairCode` prichádzajú z katalógového importu bez inej kontroly.
  it("neutralizuje bunku začínajúcu znakom vzorca v KTOROMKOĽVEK stĺpci", () => {
    const csv = buildStatesCsv([{ productKey: "P", code: "=SUM(A1:A9)", pairCode: "+1", status: "unavailable", ...SOLD_OUT }]);
    const rows = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(rows[1]).toBe("'=SUM(A1:A9);'+1;0;Skladom;Momentálne vypredané");
  });

  // Dedup podľa `code`, PRVÝ vyhráva — stará appka's zákon
  // (`import_builder.py`'s `state_rows`/`link_rows`: Shoptet aborduje celý
  // import na duplicitnom kóde). V tejto appke je `variants.code` DB
  // primárny kľúč, takže skutočný duplikát je štrukturálne nedosiahnuteľný
  // pri korektnom volajúcom — táto funkcia je obranná vrstva navyše.
  it("dedupuje podľa 'code' — prvý výskyt vyhráva, druhý sa zahodí", () => {
    const csv = buildStatesCsv([
      { productKey: "P", code: "DUP", pairCode: "1", status: "unavailable", ...SOLD_OUT },
      { productKey: "P", code: "DUP", pairCode: "2", status: "unavailable", ...SOLD_OUT },
      { productKey: "P", code: "OK", pairCode: "3", status: "unavailable", ...SOLD_OUT },
    ]);
    const rows = csv.toString("utf8").slice(1).split("\r\n").filter(Boolean);
    expect(rows).toEqual([
      "code;pairCode;stock;availabilityInStock;availabilityOutOfStock",
      "DUP;1;0;Skladom;Momentálne vypredané",
      "OK;3;0;Skladom;Momentálne vypredané",
    ]);
  });
});

// Tretia fáza „Už sa nebude predávať“ — import s applyEmptyValues 1 smie niesť
// IBA code;availabilityInStock s prázdnymi hodnotami (inak by vymazal aj iné polia).
describe("buildClearInStockCsv", () => {
  it("hlavička code;availabilityInStock, prázdne bunky + BOM + CRLF, dedup podľa kódu", () => {
    const csv = buildClearInStockCsv([
      { code: "B/S", availabilityInStock: "" },
      { code: "B/M", availabilityInStock: "" },
      { code: "B/S", availabilityInStock: "" },
    ]);
    const text = csv.toString("utf8");
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1).split("\r\n")).toEqual(["code;availabilityInStock", "B/S;", "B/M;", ""]);
  });

  it("neprázdnu hodnotu odmietne", () => {
    expect(() => buildClearInStockCsv([{ code: "B/S", availabilityInStock: "Skladom" }])).toThrow(/musí byť prázdne/);
  });

  it("iný stĺpec (navyše alebo namiesto) odmietne", () => {
    expect(() => buildClearInStockCsv([{ code: "B/S", availabilityInStock: "", availabilityOutOfStock: "" }])).toThrow(/povolené sú iba stĺpce/);
    expect(() => buildClearInStockCsv([{ code: "B/S", availabilityOutOfStock: "" }])).toThrow(/povolené sú iba stĺpce/);
    expect(() => buildClearInStockCsv([{ code: "B/S", pairCode: "7", availabilityInStock: "" }])).toThrow(/povolené sú iba stĺpce/);
  });

  it("riadok bez kódu a prázdny zoznam odmietne", () => {
    expect(() => buildClearInStockCsv([{ code: "", availabilityInStock: "" }])).toThrow(/bez kódu/);
    expect(() => buildClearInStockCsv([])).toThrow(/žiadne riadky/);
  });

  it("neutralizuje kód začínajúci znakom vzorca", () => {
    const rows = buildClearInStockCsv([{ code: "=X", availabilityInStock: "" }]).toString("utf8").slice(1).split("\r\n");
    expect(rows[1]).toBe("'=X;");
  });
});

describe("groupStateRowsByColumns", () => {
  it("rozdelí riadky podľa sady stĺpcov, poradie podľa prvého výskytu", () => {
    const a = { productKey: "P1", code: "A", pairCode: "", status: "unavailable" as const, ...SOLD_OUT };
    const b = { productKey: "P2", code: "B/S", pairCode: "7", status: "discontinued" as const, ...SALE_ENDED, productVisibility: "detailOnly" as const, variantVisibility: "1" as const };
    const c = { productKey: "P3", code: "C/S", pairCode: "8", status: "discontinued" as const, ...SALE_ENDED, variantVisibility: "1" as const };
    const d = { productKey: "P4", code: "D", pairCode: "", status: "unavailable" as const, ...SOLD_OUT };
    expect(groupStateRowsByColumns([a, b, c, d])).toEqual([[a, d], [b], [c]]);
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
      { productKey: "P", code: "A", pairCode: "", status: "unavailable" as const, ...SOLD_OUT },
      { productKey: "P", code: "B", pairCode: "", status: "unavailable" as const, ...SOLD_OUT },
    ];
    expect(dedupeStateRowsByCode(rows)).toEqual(rows);
  });

  it("zahodí KAŽDÝ ďalší výskyt toho istého 'code', zachová prvý", () => {
    const first = { productKey: "P", code: "X", pairCode: "1", status: "unavailable" as const, ...SOLD_OUT };
    const rows = [first, { ...first, pairCode: "2" }, { ...first, pairCode: "3" }];
    expect(dedupeStateRowsByCode(rows)).toEqual([first]);
  });

  it("je no-op pre prázdny zoznam", () => {
    expect(dedupeStateRowsByCode([])).toEqual([]);
  });
});
