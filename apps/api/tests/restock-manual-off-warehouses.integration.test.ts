import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { supplierStock, upozornenie, variants } from "../src/db/schema.js";
import { decodeCp1250, parseDelimited } from "../src/modules/catalog/csv.js";
import { ingestCatalog, type ExportFetcher } from "../src/modules/catalog/ingest.js";
import { DEFAULT_SNAPSHOT_LIMITS } from "../src/modules/catalog/validation.js";
import { runRestock } from "../src/modules/restock/run.js";
import type { ShoptetImportConfig } from "../src/modules/shoptet-writeback/config.js";
import { saveSupplierWarehouseName } from "../src/modules/shoptet-writeback/supplier-warehouse.js";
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
 * riadený zásobou) a zásoby podľa `cells` (predvolene predajňa 0, dodávatelia 1000);
 * ostatné riadky majú pôvodnú zásobu v predajni a 0 u dodávateľov.
 */
function twoWarehouseExport(cells: Readonly<Record<string, { readonly shop?: number; readonly supplier?: number }>>): Buffer {
  const [header, ...rows] = [...parseDelimited(decodeCp1250(FIXTURE))];
  if (header === undefined) throw new Error("Fixtúra je prázdna");
  const stockIndex = header.indexOf("stock");
  const codeIndex = header.indexOf("code");
  const textIndexes = [header.indexOf("availabilityInStock"), header.indexOf("availabilityOutOfStock")];
  const lines = [[...header.slice(0, stockIndex), "stock:Predajňa", "stock:Dodávatelia", ...header.slice(stockIndex + 1)].join(";")];
  for (const source of rows) {
    const row = [...source];
    const code = row[codeIndex] ?? "";
    let shop = row[stockIndex] ?? "0";
    let supplier = "0";
    if (code.startsWith("4859/")) {
      for (const i of textIndexes) row[i] = "";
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

async function setup(): Promise<{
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
  expect(await saveSupplierWarehouseName(db, "Dodávatelia", new Date())).toMatchObject({ ok: true });
  // Každý export iný (4859/46 v predajni), inak by ho brána vzala ako duplikát.
  let serial = 0;
  return {
    db,
    ingest: async (cells, now) => {
      serial += 1;
      const body = twoWarehouseExport({ "4859/46": { shop: serial }, ...cells });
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
