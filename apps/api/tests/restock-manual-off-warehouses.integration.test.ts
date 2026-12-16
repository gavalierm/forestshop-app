import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { restockManualOffBaseline, supplierStock, upozornenie, users, variants } from "../src/db/schema.js";
import { decodeCp1250, parseDelimited } from "../src/modules/catalog/csv.js";
import { ingestCatalog, type ExportFetcher } from "../src/modules/catalog/ingest.js";
import { DEFAULT_SNAPSHOT_LIMITS } from "../src/modules/catalog/validation.js";
import { SUPPLIER_WAREHOUSE_EMPTY_DEDUP_KEY } from "../src/modules/restock/manual-off.js";
import { runRestock, setRestockEnabled } from "../src/modules/restock/run.js";
import type { ShoptetImportConfig } from "../src/modules/shoptet-writeback/config.js";
import { SHOP_LEGACY_STOCK_DEDUP_KEY } from "../src/modules/shoptet-writeback/sale-ended-shop-stock.js";
import { saveSupplierWarehouseName } from "../src/modules/shoptet-writeback/supplier-warehouse.js";
import { resolveUpozornenie, upsertUpozornenie } from "../src/modules/upozornenia/service.js";
import { insertTestSnapshot } from "./helpers/catalog.js";
import { withCleanDb } from "./helpers/db.js";

// Ručné vypnutie pri dvoch skladoch (rozhodnutie majiteľa 16. 12. 2026):
// katalógový import sleduje IBA sklad dodávateľov. Jeho pokles z > 0 na 0,
// ktorý nespravila appka, je ručné vypnutie; pokles skladu predajne (predaj) ani
// jeho zvýšenie (storno) nie je ručné vypnutie ani zapnutie. Zvýšenie skladu
// dodávateľov v Shoptete (ručné zapnutie) značku zruší.

const FIXTURE = readFileSync(fileURLToPath(new URL("../src/modules/catalog/fixtures/shoptet-sample.csv", import.meta.url)));
const TEST_LIMITS = { ...DEFAULT_SNAPSHOT_LIMITS, minByteSize: 1_000, absoluteMinRows: 10 };
// `internalNote` produktu 4859 vo fixtúre (veľkosti 46…60).
const LINK = "https://www.huntingshop.eu/wild-t-green-nohavice";
const CONFIG: ShoptetImportConfig = {
  loginUrl: "https://example.invalid/admin/",
  importUrl: "https://example.invalid/admin/import-produktov/",
  logUrl: "https://example.invalid/admin/import-produktov/log/",
  user: "test",
  password: "test",
};

function quote(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Export s dvoma skladmi (UTF-8 s BOM, `stock:Predajňa` + `stock:Dodávatelia`)
 * z fixtúry. Veľkosti produktu 4859 majú prázdne texty dostupnosti (obchod
 * riadený zásobou), zásoby a viditeľnosť produktu podľa `cells` (predvolene
 * predajňa 0, dodávatelia 1000); ostatné riadky majú pôvodnú zásobu v predajni
 * a u dodávateľov hodnotu z `cells` (predvolene 0).
 */
function twoWarehouseExport(cells: Readonly<Record<string, { readonly shop?: number; readonly supplier?: number; readonly productVisibility?: string }>>): Buffer {
  const [header, ...rows] = [...parseDelimited(decodeCp1250(FIXTURE))];
  if (header === undefined) throw new Error("Fixtúra je prázdna");
  const stockIndex = header.indexOf("stock");
  const codeIndex = header.indexOf("code");
  const textIndexes = [header.indexOf("availabilityInStock"), header.indexOf("availabilityOutOfStock")];
  const visibilityIndex = header.indexOf("productVisibility");
  const lines = [[...header.slice(0, stockIndex), "stock:Predajňa", "stock:Dodávatelia", ...header.slice(stockIndex + 1)].join(";")];
  for (const source of rows) {
    const row = [...source];
    const code = row[codeIndex] ?? "";
    let shop = row[stockIndex] ?? "0";
    let supplier = String(cells[code]?.supplier ?? 0);
    if (code.startsWith("4859/")) {
      for (const i of textIndexes) row[i] = "";
      const visibility = cells[code]?.productVisibility;
      if (visibility !== undefined) row[visibilityIndex] = visibility;
      shop = String(cells[code]?.shop ?? 0);
      supplier = String(cells[code]?.supplier ?? 1000);
    }
    lines.push([...row.slice(0, stockIndex), shop, supplier, ...row.slice(stockIndex + 1)].map(quote).join(";"));
  }
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(lines.join("\r\n") + "\r\n", "utf8")]);
}

let close: (() => Promise<void>) | undefined;
let rawDir: string | undefined;

afterEach(async () => {
  await close?.();
  close = undefined;
  if (rawDir !== undefined) await rm(rawDir, { recursive: true, force: true });
  rawDir = undefined;
});

function fetcherOf(body: Buffer): ExportFetcher {
  return () => Promise.resolve({ body, sourceLabel: "fixtúra" });
}

// Automatika je predvolene zapnutá — východisko beží len pri nej.
async function setup(options: { readonly warehouse?: boolean; readonly restock?: boolean } = {}): Promise<{
  db: Awaited<ReturnType<typeof withCleanDb>>["db"];
  ingest: (cells: Parameters<typeof twoWarehouseExport>[0], now: Date) => Promise<void>;
  variant: (code: string) => Promise<{ state: string; manualOffAt: Date | null } | undefined>;
  card: (code: string) => Promise<{ resolvedAt: Date | null } | undefined>;
}> {
  const ctx = await withCleanDb();
  close = ctx.close;
  const { db } = ctx;
  const dir = await mkdtemp(join(tmpdir(), "forestshop-raw-"));
  rawDir = dir;
  if (options.warehouse !== false) expect(await saveSupplierWarehouseName(db, "Dodávatelia", new Date())).toMatchObject({ ok: true });
  if (options.restock !== false) await setRestockEnabled(db, true, new Date());
  // Každý export iný (4859/46 v predajni), inak by ho brána vzala ako duplikát.
  let serial = 0;
  return {
    db,
    ingest: async (cells, now) => {
      serial += 1;
      const body = twoWarehouseExport({ ...cells, "4859/46": { shop: serial, ...cells["4859/46"] } });
      const result = await ingestCatalog(db, { fetchExport: fetcherOf(body), now, rawDir: dir, limits: TEST_LIMITS });
      expect(result.status).toBe("accepted");
    },
    variant: async (code) => {
      const [row] = await db.select({ state: variants.state, manualOffAt: variants.manualOffAt }).from(variants).where(eq(variants.code, code));
      return row;
    },
    card: async (code) => {
      const [row] = await db.select({ resolvedAt: upozornenie.resolvedAt }).from(upozornenie).where(eq(upozornenie.dedupKey, `velkost-vypnuta:${code}`));
      return row;
    },
  };
}

const SUPPLIER_ROW = {
  link: LINK,
  host: "www.huntingshop.eu",
  availabilityText: "skladom",
  price: null,
  source: "json_ld" as const,
  ok: true,
  error: null,
  httpStatus: 200,
};

it("pokles skladu dodávateľov je ručné vypnutie aj pri kusoch v predajni; predaj a storno v predajni nie; ručné zapnutie v Shoptete značku zruší", async () => {
  const { db, ingest, variant, card } = await setup();
  const start = new Date();
  const at = (ms: number): Date => new Date(start.getTime() + ms);
  await db.insert(supplierStock).values(
    ["56", "58", "60"].map((sizeLabel) => ({ ...SUPPLIER_ROW, sizeLabel, availability: "available" as const, checkedAt: at(-5 * 3_600_000), confirmedAt: at(-5 * 3_600_000) })),
  );

  await ingest({ "4859/56": { shop: 3 }, "4859/60": { shop: 2 } }, at(-4 * 3_600_000));
  // 56: človek vypol sklad dodávateľov (predajňa má 3 ks, súčet ostáva kladný);
  // 60: predaj v predajni 2 → 0 (sklad dodávateľov 1000 ostáva).
  await ingest({ "4859/56": { shop: 3, supplier: 0 }, "4859/60": { shop: 0 } }, at(-3 * 3_600_000));
  expect(await variant("4859/56")).toEqual({ state: "sellable", manualOffAt: at(-3 * 3_600_000) });
  expect(await variant("4859/60")).toEqual({ state: "sellable", manualOffAt: null });
  expect((await card("4859/56"))?.resolvedAt).toBeNull();
  expect(await card("4859/60")).toBeUndefined();

  // Storno: predajňa 3 → 5 pri označenej 56 a 0 → 1 pri 60. Nie je to ručné zapnutie ani vypnutie.
  await ingest({ "4859/56": { shop: 5, supplier: 0 }, "4859/60": { shop: 1 } }, at(-2 * 3_600_000));
  expect(await variant("4859/56")).toEqual({ state: "sellable", manualOffAt: at(-3 * 3_600_000) });
  expect(await variant("4859/60")).toEqual({ state: "sellable", manualOffAt: null });

  // Automatika označenú veľkosť nezapne, hoci ju dodávateľ má.
  const importToShoptet = vi.fn(() => Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" }));
  expect(await runRestock({ db, now: at(-2 * 3_600_000 + 60_000), config: CONFIG, importToShoptet })).toEqual({ status: "nothing_to_do", overLimit: 0 });
  expect(importToShoptet).not.toHaveBeenCalled();

  // Ručné zapnutie v Shoptete (sklad dodávateľov 0 → 1000) značku zruší a kartu zatvorí.
  await ingest({ "4859/56": { shop: 5, supplier: 1000 }, "4859/60": { shop: 1 } }, at(-3_600_000));
  expect(await variant("4859/56")).toEqual({ state: "sellable", manualOffAt: null });
  expect((await card("4859/56"))?.resolvedAt).toEqual(at(-3_600_000));
});

it("vypnutie automatikou nie je ručné vypnutie ani po importe staršieho exportu; neskorší ručný pokles sa zachytí aj bez potvrdenia dodávateľa", async () => {
  const { db, ingest, variant, card } = await setup();
  const start = new Date();
  const at = (ms: number): Date => new Date(start.getTime() + ms);

  await ingest({}, at(-2 * 3_600_000));
  // Dodávateľ 58 nemá → automatika zapíše 0 (po importe, ktorý ho ešte videl s 1000).
  await db.insert(supplierStock).values({ ...SUPPLIER_ROW, sizeLabel: "58", availability: "unavailable", availabilityText: "vypredané", checkedAt: at(-60_000), confirmedAt: at(-60_000) });
  const importToShoptet = vi.fn(() => Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" }));
  expect(await runRestock({ db, now: start, config: CONFIG, importToShoptet })).toMatchObject({ status: "ok", offCodes: ["4859/58"] });
  const [written] = await db.select({ appOffWrittenAt: variants.appOffWrittenAt }).from(variants).where(eq(variants.code, "4859/58"));
  const writtenAt = written?.appOffWrittenAt?.getTime() ?? Number.NaN;
  expect(Number.isNaN(writtenAt)).toBe(false);
  const after = (ms: number): Date => new Date(writtenAt + ms);

  // Import, ktorý začal PRED zápisom, ešte nesie 1000; ďalší už 0 — vlastný zápis appky.
  await ingest({}, after(-60_000));
  await ingest({ "4859/58": { supplier: 0 } }, after(60_000));
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect(await card("4859/58")).toBeUndefined();

  // Človek ju v Shoptete zapne a znova vypne: ručné vypnutie, značka bez karty
  // (dodávateľ ju nemá — karta príde, keď ju znova bude mať).
  await ingest({ "4859/58": { supplier: 1000 } }, after(120_000));
  await ingest({ "4859/58": { supplier: 0 } }, after(180_000));
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: after(180_000) });
  expect(await card("4859/58")).toBeUndefined();
});

// Východisko ručných vypnutí pri dvoch skladoch (recenzia, nález 2): riadok
// východiska sa spotrebuje, len keď je sklad dodávateľov nastavený, export ho
// má a nie je prázdny. Prázdny sklad = karta v Upozorneniach; automatika pri
// viacerých skladoch dovtedy nebeží.
const SIZES = ["46", "48", "50", "52", "54", "56", "58", "60"];
const allSupplier = (value: number): Record<string, { readonly supplier: number }> =>
  Object.fromEntries(SIZES.map((size) => [`4859/${size}`, { supplier: value }]));
const okImport = () =>
  vi.fn(() => Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" }));
const HOUR = 3_600_000;

it("nastavený nový sklad dodávateľov s nulami nespotrebuje východisko a nič neoznačí; karta „Sklad dodávateľov je prázdny“", async () => {
  const { db, ingest, variant } = await setup();
  const start = new Date();
  const at = (ms: number): Date => new Date(start.getTime() + ms);
  await db.insert(supplierStock).values(
    ["56", "58", "60"].map((sizeLabel) => ({ ...SUPPLIER_ROW, sizeLabel, availability: "available" as const, checkedAt: at(-6 * HOUR), confirmedAt: at(-6 * HOUR) })),
  );
  // Predchádzajúci prijatý export už sklad dodávateľov mal (všade 0).
  await insertTestSnapshot(db, { fetchedAt: at(-6 * HOUR), columns: ["code", "stock:Predajňa", "stock:Dodávatelia"], stockWarehouses: ["Predajňa", "Dodávatelia"] });

  await ingest(allSupplier(0), at(-5 * HOUR));

  for (const size of ["56", "58", "60"]) expect((await variant(`4859/${size}`))?.manualOffAt).toBeNull();
  expect(await db.select().from(restockManualOffBaseline)).toEqual([]);
  const [empty] = await db.select().from(upozornenie).where(eq(upozornenie.dedupKey, SUPPLIER_WAREHOUSE_EMPTY_DEDUP_KEY));
  expect(empty).toMatchObject({ type: "sklad_dodavatelov", resolvedAt: null, title: "Sklad dodávateľov je prázdny, pred zapnutím automatiky ho treba vyplniť (1000 pri predávaných veľkostiach)" });
});

it("nenastavený sklad nespotrebuje východisko; automatika pred východiskom nič nezapíše; po vyplnení sa východisko spraví raz a karta sa zatvorí", async () => {
  const { db, ingest, variant, card } = await setup({ warehouse: false });
  const start = new Date();
  const at = (ms: number): Date => new Date(start.getTime() + ms);
  await db.insert(supplierStock).values(
    ["56", "58", "60"].map((sizeLabel) => ({ ...SUPPLIER_ROW, sizeLabel, availability: "available" as const, checkedAt: at(-6 * HOUR), confirmedAt: at(-6 * HOUR) })),
  );

  // Export so skladmi, sklad dodávateľov v appke ešte nenastavený.
  await ingest(allSupplier(0), at(-5 * HOUR));
  expect(await db.select().from(restockManualOffBaseline)).toEqual([]);

  // Sklad nastavený, ale prázdny: východisko neprebehne, automatika nič nezapíše.
  expect(await saveSupplierWarehouseName(db, "Dodávatelia", at(-4 * HOUR))).toMatchObject({ ok: true });
  await ingest(allSupplier(0), at(-4 * HOUR));
  expect(await db.select().from(restockManualOffBaseline)).toEqual([]);
  for (const size of ["56", "58", "60"]) expect((await variant(`4859/${size}`))?.manualOffAt).toBeNull();
  const before = okImport();
  const stopped = await runRestock({ db, now: at(-4 * HOUR + 60_000), config: CONFIG, importToShoptet: before });
  expect(stopped.status === "stopped" ? stopped.reason : stopped.status).toMatch(/východisk/);
  expect(before).not.toHaveBeenCalled();

  // Sklad vyplnený (1000 pri predávaných, 56 ostala ručne vypnutá): východisko raz, 56 označená.
  await ingest({ ...allSupplier(1000), "4859/56": { supplier: 0 } }, at(-3 * HOUR));
  expect(await db.select().from(restockManualOffBaseline)).toHaveLength(1);
  expect((await variant("4859/56"))?.manualOffAt).toEqual(at(-3 * HOUR));
  expect((await variant("4859/58"))?.manualOffAt).toBeNull();
  expect((await card("4859/56"))?.resolvedAt).toBeNull();
  const [empty] = await db.select().from(upozornenie).where(eq(upozornenie.dedupKey, SUPPLIER_WAREHOUSE_EMPTY_DEDUP_KEY));
  expect(empty?.resolvedAt).toEqual(at(-3 * HOUR));

  // Zrušená značka sa ďalším importom znova neoznačí (východisko len raz) a automatika beží.
  await db.update(variants).set({ manualOffAt: null, manualOffSyncedAt: null }).where(eq(variants.code, "4859/56"));
  await ingest({ ...allSupplier(1000), "4859/56": { supplier: 0 } }, at(-2 * HOUR));
  expect((await variant("4859/56"))?.manualOffAt).toBeNull();
  const after = okImport();
  expect(await runRestock({ db, now: at(-2 * HOUR + 60_000), config: CONFIG, importToShoptet: after })).toMatchObject({ status: "ok", codes: ["4859/56"] });
});

// Recenzia 3, nález 1: pri vypnutej automatike import východisko nespraví ani
// nespotrebuje (nasadenie s vypnutou automatikou tesne pred pridaním skladu
// dodávateľov); bežný pokles skladu dodávateľov sa rozpozná aj tak.
it("vypnutá automatika: vyplnený sklad dodávateľov nespraví ani nespotrebuje východisko, pokles sa označí; po zapnutí ďalší import východisko spraví raz", async () => {
  const { db, ingest, variant, card } = await setup({ restock: false });
  const start = new Date();
  const at = (ms: number): Date => new Date(start.getTime() + ms);
  await db.insert(supplierStock).values(
    ["56", "58", "60"].map((sizeLabel) => ({ ...SUPPLIER_ROW, sizeLabel, availability: "available" as const, checkedAt: at(-6 * HOUR), confirmedAt: at(-6 * HOUR) })),
  );

  await ingest({ ...allSupplier(1000), "4859/56": { supplier: 0 } }, at(-5 * HOUR));
  expect(await db.select().from(restockManualOffBaseline)).toEqual([]);
  expect((await variant("4859/56"))?.manualOffAt).toBeNull();
  expect(await card("4859/56")).toBeUndefined();

  await ingest({ ...allSupplier(1000), "4859/56": { supplier: 0 }, "4859/58": { supplier: 0 } }, at(-4 * HOUR));
  expect((await variant("4859/58"))?.manualOffAt).toEqual(at(-4 * HOUR));
  expect((await variant("4859/56"))?.manualOffAt).toBeNull();
  expect(await db.select().from(restockManualOffBaseline)).toEqual([]);

  await setRestockEnabled(db, true, at(-3 * HOUR));
  await ingest({ ...allSupplier(1000), "4859/56": { supplier: 0 }, "4859/58": { supplier: 0 } }, at(-3 * HOUR));
  expect((await variant("4859/56"))?.manualOffAt).toEqual(at(-3 * HOUR));
  expect((await card("4859/56"))?.resolvedAt).toBeNull();
  expect(await db.select({ id: restockManualOffBaseline.id }).from(restockManualOffBaseline)).toEqual([{ id: "warehouse" }]);

  await db.update(variants).set({ manualOffAt: null, manualOffSyncedAt: null }).where(eq(variants.code, "4859/56"));
  await ingest({ ...allSupplier(1000), "4859/56": { supplier: 0 }, "4859/58": { supplier: 0 } }, at(-2 * HOUR));
  expect((await variant("4859/56"))?.manualOffAt).toBeNull();
});

// Recenzia 3, nález 3: kartu starých 999999, ktorú človek vybavil, ďalší import
// so zhodným zoznamom nezaloží znova; zmenený zoznam áno.
it("karta 999999 vybavená človekom: rovnaký zoznam ju nezaloží znova, zmenený áno", async () => {
  const { db, ingest } = await setup();
  const start = new Date();
  const at = (ms: number): Date => new Date(start.getTime() + ms);
  const legacyCards = async (): Promise<(typeof upozornenie.$inferSelect)[]> =>
    db.select().from(upozornenie).where(eq(upozornenie.dedupKey, SHOP_LEGACY_STOCK_DEDUP_KEY)).orderBy(upozornenie.createdAt);
  const [user] = await db
    .insert(users)
    .values({ email: "operator@forestshop.sk", passwordHash: "x", displayName: "Operátor", role: "manazer" })
    .returning({ id: users.id });
  if (user === undefined) throw new Error("príprava zlyhala");

  await ingest({ "4859/48": { shop: 999_999 } }, at(-3 * HOUR));
  const [open] = await legacyCards();
  if (open === undefined) throw new Error("karta chýba");
  expect(await resolveUpozornenie(db, { id: open.id, resolvedByUserId: user.id, now: at(-3 * HOUR + 60_000) })).toBe(true);

  await ingest({ "4859/48": { shop: 999_999 } }, at(-2 * HOUR));
  expect(await legacyCards()).toHaveLength(1);

  await ingest({ "4859/48": { shop: 999_999 }, "4859/52": { shop: 999_999 } }, at(-HOUR));
  const cards = await legacyCards();
  expect(cards).toHaveLength(2);
  expect(cards[1]).toMatchObject({ resolvedAt: null, createdAt: at(-HOUR) });
  expect(cards[1]?.details).toContain("4859/48, 4859/52");
});

// Staré 999999 v sklade predajne po pridaní skladu (recenzia, nález 8).
it("hodnota ≥ 100000 v sklade predajne: jedna karta so zoznamom kódov; zatvorí sa, keď také hodnoty zmiznú", async () => {
  const { db, ingest } = await setup();
  const start = new Date();
  const at = (ms: number): Date => new Date(start.getTime() + ms);
  const legacyCard = async (): Promise<(typeof upozornenie.$inferSelect)[]> =>
    db.select().from(upozornenie).where(eq(upozornenie.dedupKey, SHOP_LEGACY_STOCK_DEDUP_KEY));

  await ingest({ "4859/48": { shop: 999_999 }, "4859/52": { shop: 100_000 }, "4859/54": { shop: 99_999 } }, at(-2 * HOUR));
  const [open] = await legacyCard();
  expect(open).toMatchObject({ type: "sklad_dodavatelov", resolvedAt: null, title: "V sklade predajne sú staré hodnoty 999999, prepíšte ich skutočnými kusmi" });
  expect(open?.details).toContain("4859/48, 4859/52");
  expect(open?.details).not.toContain("4859/54");

  await ingest({ "4859/48": { shop: 2 } }, at(-HOUR));
  const cards = await legacyCard();
  expect(cards).toHaveLength(1);
  expect(cards[0]?.resolvedAt).toEqual(at(-HOUR));
});

// Recenzia 2, nález 1: skrytý produkt (hidden, blocked, …) je `discontinued`,
// ale predaj veľkosti neskončil — ručná značka veľkosti musí ostať.
it("skrytie produktu značku veľkosti nezruší; po zviditeľnení ju automatika nezapne a ukáže kartu", async () => {
  const { db, ingest, variant, card } = await setup();
  const start = new Date();
  const at = (ms: number): Date => new Date(start.getTime() + ms);
  await db.insert(supplierStock).values({ ...SUPPLIER_ROW, sizeLabel: "56", availability: "available", checkedAt: at(-5 * HOUR), confirmedAt: at(-5 * HOUR) });
  // Iný predávaný produkt drží sklad dodávateľov vyplnený, aj keď je 4859 skrytý.
  const other = { "40237/M": { supplier: 1000 } };
  const hidden = Object.fromEntries(SIZES.map((size) => [`4859/${size}`, { productVisibility: "hidden" }]));

  await ingest(other, at(-4 * HOUR));
  await ingest({ ...other, "4859/56": { supplier: 0 } }, at(-3 * HOUR));
  expect(await variant("4859/56")).toEqual({ state: "out_of_stock", manualOffAt: at(-3 * HOUR) });
  expect((await card("4859/56"))?.resolvedAt).toBeNull();

  await ingest({ ...other, ...hidden, "4859/56": { supplier: 0, productVisibility: "hidden" } }, at(-2 * HOUR));
  expect(await variant("4859/56")).toEqual({ state: "discontinued", manualOffAt: at(-3 * HOUR) });
  expect((await card("4859/56"))?.resolvedAt).toBeNull();

  // Produkt znova viditeľný, dodávateľ veľkosť má: automatika ju nezapne, karta ostáva otvorená.
  await ingest({ ...other, "4859/56": { supplier: 0 } }, at(-HOUR));
  expect(await variant("4859/56")).toEqual({ state: "out_of_stock", manualOffAt: at(-3 * HOUR) });
  const importToShoptet = okImport();
  expect(await runRestock({ db, now: at(-HOUR + 60_000), config: CONFIG, importToShoptet })).toEqual({ status: "nothing_to_do", overLimit: 0 });
  expect(importToShoptet).not.toHaveBeenCalled();
  expect((await card("4859/56"))?.resolvedAt).toBeNull();
});

// Recenzia 2, nález 2: značka z obdobia jedného skladu nemá v DB hodnotu skladu
// dodávateľov. Prvý export so skladmi, ktorý ju ukáže zapnutú, je ručné zapnutie.
it("značka bez hodnoty skladu dodávateľov v DB: export s kladnou hodnotou ju zruší a kartu zatvorí", async () => {
  const { db, ingest, variant, card } = await setup();
  const start = new Date();
  const at = (ms: number): Date => new Date(start.getTime() + ms);
  await ingest({}, at(-3 * HOUR));
  // 56: celý stock_by_warehouse NULL (jeden sklad); 58: bez kľúča skladu dodávateľov.
  const mark = { manualOffAt: at(-5 * HOUR), manualOffSyncedAt: at(-5 * HOUR) };
  await db.update(variants).set({ ...mark, stockByWarehouse: null }).where(eq(variants.code, "4859/56"));
  await db.update(variants).set({ ...mark, stockByWarehouse: { Predajňa: 0 } }).where(eq(variants.code, "4859/58"));
  for (const code of ["4859/56", "4859/58"]) {
    await upsertUpozornenie(db, { type: "velkost_vypnuta", source: "appka", title: code, dedupKey: `velkost-vypnuta:${code}`, now: at(-5 * HOUR) });
  }

  await ingest({}, at(-2 * HOUR));

  for (const code of ["4859/56", "4859/58"]) {
    expect((await variant(code))?.manualOffAt).toBeNull();
    expect((await card(code))?.resolvedAt).toEqual(at(-2 * HOUR));
  }
});

// Recenzia 2, nález 3: prázdny sklad dodávateľov po východisku — rovnaká poistka
// ako pred ním: poklesy sa neoznačia, karta, automatika nebeží.
it("neskorší prázdny sklad dodávateľov nič neoznačí, otvorí kartu a zastaví automatiku; po vyplnení sa karta zatvorí", async () => {
  const { db, ingest, variant } = await setup();
  const start = new Date();
  const at = (ms: number): Date => new Date(start.getTime() + ms);
  await db.insert(supplierStock).values(
    ["56", "58", "60"].map((sizeLabel) => ({ ...SUPPLIER_ROW, sizeLabel, availability: "available" as const, checkedAt: at(-6 * HOUR), confirmedAt: at(-6 * HOUR) })),
  );
  const emptyCard = async (): Promise<{ resolvedAt: Date | null } | undefined> => {
    const [row] = await db.select({ resolvedAt: upozornenie.resolvedAt }).from(upozornenie).where(eq(upozornenie.dedupKey, SUPPLIER_WAREHOUSE_EMPTY_DEDUP_KEY));
    return row;
  };

  await ingest(allSupplier(1000), at(-5 * HOUR));
  expect(await db.select().from(restockManualOffBaseline)).toHaveLength(1);

  await ingest(allSupplier(0), at(-4 * HOUR));
  for (const size of SIZES) expect((await variant(`4859/${size}`))?.manualOffAt).toBeNull();
  expect((await emptyCard())?.resolvedAt).toBeNull();
  const stoppedImport = okImport();
  const stopped = await runRestock({ db, now: at(-4 * HOUR + 60_000), config: CONFIG, importToShoptet: stoppedImport });
  expect(stopped.status === "stopped" ? stopped.reason : stopped.status).toMatch(/Sklad dodávateľov je prázdny/);
  expect(stoppedImport).not.toHaveBeenCalled();

  await ingest(allSupplier(1000), at(-3 * HOUR));
  expect((await emptyCard())?.resolvedAt).toEqual(at(-3 * HOUR));
  for (const size of SIZES) expect((await variant(`4859/${size}`))?.manualOffAt).toBeNull();
  expect(await runRestock({ db, now: at(-3 * HOUR + 60_000), config: CONFIG, importToShoptet: okImport() })).toEqual({ status: "nothing_to_do", overLimit: 0 });
});
