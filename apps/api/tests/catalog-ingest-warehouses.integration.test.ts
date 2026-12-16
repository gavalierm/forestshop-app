import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import { catalogSnapshots, ingestIssues, upozornenie, variants } from "../src/db/schema.js";
import { decodeCp1250, parseDelimited } from "../src/modules/catalog/csv.js";
import { CATALOG_REJECTED_DEDUP_KEY, importCatalog } from "../src/modules/catalog/import-with-alert.js";
import { ingestCatalog, type ExportFetcher } from "../src/modules/catalog/ingest.js";
import { DEFAULT_SNAPSHOT_LIMITS } from "../src/modules/catalog/validation.js";
import { saveSupplierWarehouseName } from "../src/modules/shoptet-writeback/supplier-warehouse.js";
import { withCleanDb } from "./helpers/db.js";

// E-shop s dvoma skladmi (testovací Shoptet, 14. 12. 2026): export je UTF-8 s BOM
// a namiesto `stock` nesie `stock:<presný názov skladu>` pre každý sklad. Tu sa
// z reálnej cp1250 fixtúry (35 riadkov) postaví presne taký export: `stock` →
// `stock:Predvolený sklad` (pôvodné hodnoty) + nový `stock:Dodávatelia`.
const FIXTURE = readFileSync(fileURLToPath(new URL("../src/modules/catalog/fixtures/shoptet-sample.csv", import.meta.url)));
const TEST_LIMITS = { ...DEFAULT_SNAPSHOT_LIMITS, minByteSize: 1_000, absoluteMinRows: 10 };
const NOW = new Date("2026-12-16T10:00:00Z");

const SUPPLIER_STOCK: Readonly<Record<string, string>> = { "40237/3XL": "5", "40287": "" };

function quote(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function multiWarehouseExport(): Buffer {
  const [header, ...rows] = [...parseDelimited(decodeCp1250(FIXTURE))];
  if (header === undefined) throw new Error("Fixtúra je prázdna");
  const stockIndex = header.indexOf("stock");
  const codeIndex = header.indexOf("code");
  const lines: string[] = [];
  // Hlavička: `stock` premenovaný, nový sklad vložený hneď za ním (posledný prázdny stĺpec ostáva).
  lines.push([...header.slice(0, stockIndex), "stock:Predvolený sklad", "stock:Dodávatelia", ...header.slice(stockIndex + 1)].join(";"));
  for (const row of rows) {
    const supplier = SUPPLIER_STOCK[row[codeIndex] ?? ""] ?? "0";
    lines.push([...row.slice(0, stockIndex + 1), supplier, ...row.slice(stockIndex + 1)].map(quote).join(";"));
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

async function boot(): Promise<{ db: Awaited<ReturnType<typeof withCleanDb>>["db"]; dir: string }> {
  const ctx = await withCleanDb();
  close = ctx.close;
  rawDir = await mkdtemp(join(tmpdir(), "forestshop-raw-"));
  return { db: ctx.db, dir: rawDir };
}

function fetcherOf(body: Buffer): ExportFetcher {
  return () => Promise.resolve({ body, sourceLabel: "fixtúra" });
}

it("UTF-8 export s BOM a dvoma skladmi: varianty majú súčet aj zásobu po skladoch, snapshot zapíše sklady", async () => {
  const { db, dir } = await boot();

  const result = await ingestCatalog(db, { fetchExport: fetcherOf(multiWarehouseExport()), now: NOW, rawDir: dir, limits: TEST_LIMITS });

  expect(result.status).toBe("accepted");
  expect(result).toMatchObject({ variantCount: 35, productCount: 8 });

  const [snapshot] = await db.select().from(catalogSnapshots);
  expect(snapshot?.stockWarehouses).toEqual(["Predvolený sklad", "Dodávatelia"]);
  expect(snapshot?.columns[0]).toBe("code");

  // Zásoba v exporte -11 (predajňa) + 5 (dodávatelia): súčet je záporný, nie anomália.
  const [nohavice] = await db.select().from(variants).where(eq(variants.code, "40237/3XL"));
  expect(nohavice?.stock).toBe(-6);
  expect(nohavice?.stockByWarehouse).toEqual({ "Predvolený sklad": -11, Dodávatelia: 5 });

  // Prázdna bunka skladu = 0; diakritika z UTF-8 je správne dekódovaná.
  const [ciapka] = await db.select().from(variants).where(eq(variants.code, "40287"));
  expect(ciapka?.stock).toBe(-111);
  expect(ciapka?.stockByWarehouse).toEqual({ "Predvolený sklad": -111, Dodávatelia: 0 });
  expect(ciapka?.name).toBe("Čiapka Polar FOREST");

  expect(await db.select().from(ingestIssues).where(eq(ingestIssues.kind, "invalid_stock"))).toEqual([]);
});

it("pôvodný cp1250 export s jediným stock: snapshot bez skladov, varianty bez zásoby po skladoch", async () => {
  const { db, dir } = await boot();

  const result = await ingestCatalog(db, { fetchExport: fetcherOf(FIXTURE), now: NOW, rawDir: dir, limits: TEST_LIMITS });

  expect(result.status).toBe("accepted");
  const [snapshot] = await db.select().from(catalogSnapshots);
  expect(snapshot?.stockWarehouses).toBeNull();
  const [nohavice] = await db.select().from(variants).where(eq(variants.code, "40237/3XL"));
  expect(nohavice?.stock).toBe(-11);
  expect(nohavice?.stockByWarehouse).toBeNull();
});

it("nastavený sklad dodávateľov, ktorý export nemá: import odmietnutý, katalóg nezmenený, karta v Upozorneniach", async () => {
  const { db, dir } = await boot();
  // Uloženie bez prijatého exportu sa nekontroluje voči skladom (nie je voči čomu).
  expect(await saveSupplierWarehouseName(db, "  Sklad dodávateľov  ", NOW)).toEqual({ ok: true, name: "Sklad dodávateľov" });

  const result = await importCatalog(db, { fetchExport: fetcherOf(multiWarehouseExport()), now: NOW, rawDir: dir, limits: TEST_LIMITS });

  expect(result.status).toBe("rejected");
  const reason = result.status === "rejected" ? result.reason : "";
  expect(reason).toContain("stock:Sklad dodávateľov");
  expect(reason).toContain("Katalóg zostáva nezmenený");
  expect(await db.select().from(variants)).toEqual([]);
  const cards = await db.select().from(upozornenie).where(eq(upozornenie.dedupKey, CATALOG_REJECTED_DEDUP_KEY));
  expect(cards).toHaveLength(1);
  expect(cards[0]?.details).toContain("stock:Sklad dodávateľov");
});

it("po prijatom exporte so skladmi je starý tvar so stĺpcom stock odmietnutý: katalóg nezmenený, karta v Upozorneniach", async () => {
  const { db, dir } = await boot();
  const first = await importCatalog(db, { fetchExport: fetcherOf(multiWarehouseExport()), now: NOW, rawDir: dir, limits: TEST_LIMITS });
  expect(first.status).toBe("accepted");
  const [predtym] = await db.select().from(variants).where(eq(variants.code, "40237/3XL"));

  const later = new Date(NOW.getTime() + 60 * 60 * 1000);
  const result = await importCatalog(db, { fetchExport: fetcherOf(FIXTURE), now: later, rawDir: dir, limits: TEST_LIMITS });

  expect(result.status).toBe("rejected");
  const reason = result.status === "rejected" ? result.reason : "";
  expect(reason).toContain("Predvolený sklad, Dodávatelia");
  expect(reason).toContain("Katalóg zostáva nezmenený");
  const [potom] = await db.select().from(variants).where(eq(variants.code, "40237/3XL"));
  expect(potom?.stock).toBe(predtym?.stock);
  expect(potom?.stockByWarehouse).toEqual(predtym?.stockByWarehouse);
  const cards = await db.select().from(upozornenie).where(eq(upozornenie.dedupKey, CATALOG_REJECTED_DEDUP_KEY));
  expect(cards).toHaveLength(1);
});
