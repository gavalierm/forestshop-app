/**
 * Shoptet bulk-import CSV — presne dialekt overený naživo v sesterskom
 * projekte `parovanie_produktov` (`src/parovanie/writer.py`'s
 * `shoptet_writer`/`write_import`): UTF-8 s BOM, `;` oddeľovač, CRLF, hlavička
 * `code;pairCode;internalNote`. Prázdnu bunku Shoptet pri importe bez voľby
 * „aplikovať prázdne hodnoty" (`applyEmptyValues` 0, tak idú všetky bežné
 * importy appky) ignoruje a hodnota ostane; s `applyEmptyValues` 1 ju
 * vymaže (`seoTitle`, overené 28. 11. 2026). Súbor preto nesie LEN stĺpce,
 * ktoré chce zmeniť, nikdy viac (issue 122's zadanie: "iba také stĺpce, ktoré
 * chce zmeniť" + párovacie stĺpce) — výsledok tak nezávisí od nastavenia
 * voľby vo formulári.
 */

import { AVAILABILITY_FIELDS, assertWritableAvailabilityText, type AvailabilityField } from "../shop-availability/states.js";
import { csvSafe } from "./formula-guard.js";

export interface WritebackRow {
  readonly code: string;
  readonly pairCode: string;
  readonly internalNote: string;
}

const HEADER = ["code", "pairCode", "internalNote"] as const;
assertNoStockColumn("buildWritebackCsv", HEADER);

/** Shoptet CSV field-quoting: quote only when the value needs it (contains
 * the delimiter, a double quote, or a line break), doubling any inner quote —
 * the standard CSV escaping rule, same as Python's csv.QUOTE_MINIMAL. */
function quoteField(value: string): string {
  if (/[;"\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function rowToLine(values: readonly string[]): string {
  return values.map(quoteField).join(";");
}

// Pri dvoch skladoch Shoptet zapíše `stock` do PREDVOLENÉHO skladu = predajne.
// Zásobu smie zapisovať LEN stavový import a restock (`buildStatesCsv`,
// `buildRestockCsv`, stĺpec vyberá `supplier-warehouse.ts`); každá iná statická
// hlavička sa pri načítaní modulu overí, že žiadny skladový stĺpec nenesie.
function isStockColumn(column: string): boolean {
  return column === "stock" || column.startsWith("stock:") || column.startsWith("stockLocation");
}

function assertNoStockColumn(name: string, header: readonly string[]): void {
  if (header.some(isStockColumn)) {
    throw new Error(`${name}: hlavička nesmie obsahovať skladový stĺpec (${header.join(";")})`);
  }
}

// issue 153: CSV-injection ochrana PRI ZÁPISE — `csvSafe` sa aplikuje na
// KAŽDÚ bunku DÁTOVÉHO riadku (nie na hlavičku, tá je statická), bez ohľadu
// na to, čo už overila validácia vyššie (`code`/`pairCode` prichádzajú z
// katalógového importu, ktorý ŽIADNU takú kontrolu nerobí). Poradie MUSÍ byť
// `csvSafe` PRED `quoteField` — pridaná úvodná `'` sama osebe nikdy
// nevyžaduje CSV-uvodzovanie, ale pôvodná hodnota môže, takže `quoteField`
// beží AŽ na výslednom (už neutralizovanom) reťazci.
function dataRowToLine(values: readonly string[]): string {
  return values.map(csvSafe).map(quoteField).join(";");
}

/**
 * Dedup podľa `code`, PRVÝ výskyt vyhráva — Shoptet zruší CELÝ import pri
 * duplicitnom kóde. issue 423: zlúčený linkový import spája produktovú cestu
 * (`select-changes.ts`, split-riadené varianty VYLÚČENÉ) a per-veľkosť cestu
 * (`select-variant-links.ts`, LEN split-riadené varianty) — tie sú
 * konštrukčne DISJUNKTNÉ po kóde, takže tu duplikát nikdy nevznikne;
 * `variants.code` je navyše DB primárny kľúč. Táto funkcia je obranná vrstva
 * navyše (rovnaký princíp ako `dedupeStateRowsByCode`), nikdy jediná ochrana.
 * Volajúci (`run-writeback.ts`) dáva per-veľkosť riadky PRVÉ, aby pri
 * (nemožnom) strete kódu vyhral konkrétnejší per-veľkosť link, nie produktový
 * override.
 */
export function dedupeWritebackRowsByCode(rows: readonly WritebackRow[]): readonly WritebackRow[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    if (seen.has(r.code)) return false;
    seen.add(r.code);
    return true;
  });
}

/**
 * Builds the write-back CSV as a Buffer ready to upload — UTF-8 BOM prefix,
 * one row per given variant (caller decides which variants: one per changed
 * product's variant codes, `select-changes.ts`; plus split per-size links,
 * `select-variant-links.ts`, issue 423). Throws when given no rows —
 * Shoptet's bulk import must never be invoked with a file that changes
 * nothing.
 */
export function buildWritebackCsv(rows: readonly WritebackRow[]): Buffer {
  if (rows.length === 0) {
    throw new Error("buildWritebackCsv: žiadne riadky na zápis — CSV sa nesmie nahrať prázdne");
  }
  const lines = [rowToLine(HEADER), ...rows.map((r) => dataRowToLine([r.code, r.pairCode, r.internalNote]))];
  const bom = "﻿";
  return Buffer.from(bom + lines.join("\r\n") + "\r\n", "utf8");
}

function stockCell(stock: number): string {
  if (!Number.isInteger(stock)) throw new Error(`Neplatná zásoba „${String(stock)}" — musí byť celé číslo`);
  return String(stock);
}

// Text dostupnosti ide do Shoptetu LEN cez `buildStatesCsv` (jediný
// zapisovaný text je „Predaj skončil") a builder pred zápisom overí KAŽDÝ
// zapisovaný (neprázdny) text cez `assertWritableAvailabilityText`
// (`shop-availability/states.ts`): neznámy názov by Shoptet pri importe založil
// ako NOVÚ dostupnosť a výslovné „Skladom" / „Momentálne vypredané" by
// prepísalo predvolený text obchodu (rozhodnutie majiteľa 7. 12. 2026) —
// builder preto vyhodí a nič sa nenahrá. Prázdny text sem nepatrí nikdy
// (assert ho odmietne): pole vyprázdňuje iba samostatný
// `buildClearAvailabilityCsv`.
function availabilityCells(row: { readonly stock: number; readonly availabilityOutOfStock?: string }): string[] {
  if (row.availabilityOutOfStock !== undefined) assertWritableAvailabilityText(row.availabilityOutOfStock);
  return [stockCell(row.stock), ...(row.availabilityOutOfStock === undefined ? [] : [row.availabilityOutOfStock])];
}

// `stock` pri e-shope s jedným skladom, `stock:<sklad dodávateľov>` pri
// viacerých (nikdy vtedy `stock`, ten by vynuloval predajňu). Vyberá ho
// `resolveStateStockColumn` (`supplier-warehouse.ts`) z posledného prijatého
// exportu — pre stavový zápis aj pre restock.
export type StateStockColumn = "stock" | `stock:${string}`;

function assertStockColumn(name: string, stockColumn: StateStockColumn): void {
  if (stockColumn !== "stock" && (!stockColumn.startsWith("stock:") || stockColumn.length <= "stock:".length)) {
    throw new Error(`${name}: neplatný skladový stĺpec "${stockColumn}"`);
  }
}

// issue 213: prepnutie vypredaného produktu späť na „Skladom". Vlastný tvar
// riadku (iné stĺpce než odkaz na dodávateľa vyššie), ale ZÁMERNE v tomto
// súbore a cez to isté `dataRowToLine` — ochrana proti CSV-injection
// (`.claude/rules/shoptet-writeback.md`) platí pre KAŽDÚ cestu zápisu do
// Shoptetu, nikdy sa stĺpce neskladajú mimo tohto modulu.
//
// Obchod riadený zásobou (3. 12. 2026): zapisuje sa kanonický riadok „predáva
// sa" (`availabilityWrite("selling", stĺpec)` — IBA zásoba: 999999 pri jednom
// sklade, 1000 v sklade dodávateľov pri viacerých; automatika po veľkostiach
// v tom istom súbore zapisuje aj vypnutie 0, `restock/switch-off.ts`). Texty dostupnosti
// sa NEZAPISUJÚ (rozhodnutie majiteľa 7. 12. 2026: prázdne pole = predvolený
// text obchodu; starý výslovný text vyprázdni po tomto importe
// `buildClearAvailabilityCsv`, `restock/run.ts`). `productVisibility` sa
// NEZAPISUJE — automatizácia vyberá len `visible` produkty, stĺpec by len
// prepisoval existujúci stav. Pravidlo issue 219 („zásoba sa nezapisuje") je
// historické: bez zásoby > 0 sa dnes produkt kúpiť nedá. Skladový stĺpec
// (`stock` / `stock:<sklad dodávateľov>`) vyberá `resolveStateStockColumn`
// rovnako ako pri stavovom zápise.
export interface RestockCsvRow {
  readonly code: string;
  readonly pairCode: string;
  readonly stock: number;
}

export function buildRestockCsv(rows: readonly RestockCsvRow[], stockColumn: StateStockColumn): Buffer {
  assertStockColumn("buildRestockCsv", stockColumn);
  if (rows.length === 0) {
    throw new Error("buildRestockCsv: žiadne riadky na zápis — CSV sa nesmie nahrať prázdne");
  }
  const header = ["code", "pairCode", stockColumn];
  const lines = [rowToLine(header), ...rows.map((r) => dataRowToLine([r.code, r.pairCode, stockCell(r.stock)]))];
  const bom = "\uFEFF";
  return Buffer.from(bom + lines.join("\r\n") + "\r\n", "utf8");
}

// issue 387 E7: stavový zápis (rozhodnutia "📦 Dodávateľ nemá skladom"/"🚫 Už sa
// nebude predávať" z obrazovky Párovanie) — SAMOSTATNÝ CSV import, nikdy
// kombinovaný s linkovým vyššie. Stĺpce sú DISJUNKTNÉ od `WritebackRow` (žiadny
// `internalNote`), ale ZÁMERNE v tomto súbore a cez to isté `dataRowToLine`.
//
// Riadok nesie LEN stĺpce, ktoré pre daný produkt meníme, a žiadne prázdne
// bunky: prázdnu bunku Shoptet pri importe s applyEmptyValues 0 ignoruje, ale
// s applyEmptyValues 1 hodnotu vymaže (`seoTitle`, overené 28. 11. 2026) —
// „nemeniť" tak nesmie závisieť od voľby vo formulári. Vyprázdniť pole vie
// iba import s applyEmptyValues 1 (`buildClearAvailabilityCsv`). Preto:
//  - „Dodávateľ nemá skladom" → IBA zásoba = 0 (vypredané,
//    `availabilityWrite("sold_out")`; rozhodnutie majiteľa 7. 12. 2026: text
//    prepne Shoptet sám podľa zásoby, starý výslovný „Skladom" / „Momentálne
//    vypredané" vyprázdni `buildClearAvailabilityCsv`), BEZ
//    `productVisibility` (predtým `visible` zobrazilo aj produkt, ktorý
//    majiteľ skryl);
//  - „Už sa nebude predávať" (rozhodnutie majiteľa 5. 12. 2026) →
//    zásoba a `availabilityOutOfStock` = `0;Predaj skončil` BEZ
//    `availabilityInStock` (prázdna bunka by sa pri bežnom importe ignorovala;
//    pole vyprázdni samostatný `buildClearAvailabilityCsv`), navyše
//    `variantVisibility` (0, jediná viditeľná veľkosť 1) a
//    `productVisibility=detailOnly` LEN pri produkte, ktorý je dnes
//    `visible`/`detailOnly` (skrytý/blokovaný ostáva, stĺpec sa preň neposiela).
// Zásoba ide do stĺpca `stockColumn` (`stock` alebo `stock:<sklad dodávateľov>`,
// `resolveStateStockColumn`); `stateCsvColumns` ho pri zoskupovaní volá `stock`.
// Riadky s rôznou sadou stĺpcov nemôžu byť v jednom súbore (jedna hlavička) —
// `groupStateRowsByColumns` ich rozdelí na samostatné importy
// (`run-state-writeback.ts`).
export interface StateCsvRow {
  /** Produkt riadku — nejde do CSV, slúži na označenie `stateSyncedAt` po úspechu. */
  readonly productKey: string;
  readonly code: string;
  readonly pairCode: string;
  readonly stock: number;
  /** Len ukončený riadok („Predaj skončil"); chýba = stĺpec sa NEPOSIELA
   * (vypredaný riadok nesie iba zásobu). */
  readonly availabilityOutOfStock?: string;
  /** Len ukončený produkt s variantmi: "0" skrytá veľkosť, "1" jediná viditeľná. */
  readonly variantVisibility?: "0" | "1";
  /** Len ukončený produkt, ktorý je dnes `visible`/`detailOnly`. */
  readonly productVisibility?: "detailOnly";
  /** Riadok ručnej značky VEĽKOSTI („Dodávateľ nemá", `variant.manual_off_at`),
   * nie rozhodnutia produktu — po úspechu sa označí značka, nie `pairing_decision`.
   * Nejde do CSV. */
  readonly sizeMark?: true;
}

const STATE_BASE_HEADER = ["code", "pairCode"] as const;
/** Stĺpce, ktoré riadok zapisuje — rovnaké poradie ako v hlavičke CSV
 * (`stock` tu zastupuje skladový stĺpec, ktorý dosadí `buildStatesCsv`). */
export function stateCsvColumns(row: StateCsvRow): readonly string[] {
  return [
    ...STATE_BASE_HEADER,
    ...(row.productVisibility === undefined ? [] : ["productVisibility"]),
    ...(row.variantVisibility === undefined ? [] : ["variantVisibility"]),
    "stock",
    ...(row.availabilityOutOfStock === undefined ? [] : ["availabilityOutOfStock"]),
  ];
}

/**
 * Rozdelí riadky podľa sady stĺpcov (poradie skupín aj riadkov v nich podľa
 * prvého výskytu). Každá skupina je jeden samostatný import do Shoptetu.
 */
export function groupStateRowsByColumns(rows: readonly StateCsvRow[]): readonly (readonly StateCsvRow[])[] {
  const groups = new Map<string, StateCsvRow[]>();
  for (const row of rows) {
    const key = stateCsvColumns(row).join(";");
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [row]);
    else group.push(row);
  }
  return [...groups.values()];
}

/**
 * Dedup podľa `code`, PRVÝ výskyt vyhráva — stará appka's zákon ("Each code
 * appears ONCE — Shoptet aborts the whole import on a duplicate code").
 * `variants.code` je v tejto appke DB primárny kľúč (`schema-catalog.ts`),
 * takže skutočný duplikát v `rows` je štrukturálne nedosiahnuteľný pri
 * korektnom volajúcom — táto funkcia je obranná vrstva navyše, nikdy
 * jediná ochrana. Exportovaná samostatne (nie len vnorená v
 * `buildStatesCsv`), aby volajúci (`run-state-writeback.ts`) mohol z NEJ
 * istej odvodiť presný `expectedRows` pre Log-overenie výsledku importu —
 * jeden zdroj pravdy pre "koľko riadkov sa reálne zapíše".
 */
export function dedupeStateRowsByCode(rows: readonly StateCsvRow[]): readonly StateCsvRow[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    if (seen.has(r.code)) return false;
    seen.add(r.code);
    return true;
  });
}

/** Jeden import: všetky riadky musia mať tú istú sadu stĺpcov (`groupStateRowsByColumns`). */
export function buildStatesCsv(rows: readonly StateCsvRow[], stockColumn: StateStockColumn): Buffer {
  assertStockColumn("buildStatesCsv", stockColumn);
  const deduped = dedupeStateRowsByCode(rows);
  const first = deduped[0];
  if (first === undefined) {
    throw new Error("buildStatesCsv: žiadne riadky na zápis — CSV sa nesmie nahrať prázdne");
  }
  const columns = stateCsvColumns(first);
  const header = columns.map((column) => (column === "stock" ? stockColumn : column));
  const lines = [
    rowToLine(header),
    ...deduped.map((r) => {
      if (stateCsvColumns(r).join(";") !== columns.join(";")) {
        throw new Error("buildStatesCsv: riadky s rôznymi stĺpcami — rozdeľ ich cez groupStateRowsByColumns");
      }
      return dataRowToLine([
        r.code,
        r.pairCode,
        ...(r.productVisibility === undefined ? [] : [r.productVisibility]),
        ...(r.variantVisibility === undefined ? [] : [r.variantVisibility]),
        ...availabilityCells(r),
      ]);
    }),
  ];
  const bom = "\uFEFF";
  return Buffer.from(bom + lines.join("\r\n") + "\r\n", "utf8");
}

// Vyprázdňovací import (rozhodnutie majiteľa 5. a 7. 12. 2026): Shoptet
// prázdnu bunku pri bežnom importe (applyEmptyValues 0) IGNORUJE; vyprázdni ju
// iba import s voľbou „aplikovať prázdne hodnoty" (applyEmptyValues 1) — a tá
// by vymazala KAŽDÝ prázdny stĺpec v súbore. Preto tento builder pustí IBA
// hlavičku `code;<column>`, kde `column` je JEDNO pole dostupnosti
// (`availabilityInStock` alebo `availabilityOutOfStock`), a IBA prázdne
// hodnoty (`code;availabilityInStock` overené naživo 5. 12. 2026 na skúšobnom
// produkte: zmenil sa iba tento stĺpec); dve polia = dva samostatné importy.
// Akýkoľvek iný tvar vyhodí, aby applyEmptyValues 1 nikdy nešlo s iným
// stĺpcom. Volajúci (`run-state-writeback.ts`, `restock/run.ts`) nahrávajú
// výsledok s `applyEmptyValues: true`.
export function buildClearAvailabilityCsv(column: AvailabilityField, rows: readonly Readonly<Record<string, string>>[]): Buffer {
  if (!AVAILABILITY_FIELDS.includes(column)) {
    throw new Error(`buildClearAvailabilityCsv: vyprázdniť sa smie iba pole dostupnosti (${AVAILABILITY_FIELDS.join(", ")}), dostal som ${column}`);
  }
  const header = ["code", column] as const;
  // Dedup podľa `code` (prvý vyhráva) — rovnaká obranná vrstva ako `dedupeStateRowsByCode`.
  const seen = new Set<string>();
  const deduped = rows.filter((r) => {
    const code = r["code"] ?? "";
    if (seen.has(code)) return false;
    seen.add(code);
    return true;
  });
  if (deduped.length === 0) {
    throw new Error("buildClearAvailabilityCsv: žiadne riadky na zápis — CSV sa nesmie nahrať prázdne");
  }
  const lines = [
    rowToLine(header),
    ...deduped.map((r) => {
      const columns = Object.keys(r);
      if (columns.join(";") !== header.join(";")) {
        throw new Error(`buildClearAvailabilityCsv: povolené sú iba stĺpce ${header.join(";")}, dostal som ${columns.join(";")}`);
      }
      const code = r["code"] ?? "";
      if (code === "") throw new Error("buildClearAvailabilityCsv: riadok bez kódu");
      if (r[column] !== "") {
        throw new Error(`buildClearAvailabilityCsv: ${column} musí byť prázdne (kód ${code})`);
      }
      return dataRowToLine([code, ""]);
    }),
  ];
  const bom = "\uFEFF";
  return Buffer.from(bom + lines.join("\r\n") + "\r\n", "utf8");
}
