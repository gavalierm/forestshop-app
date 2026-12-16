import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { pairingDecisions, productSupplierLinkOverrides, restockEvents, restockManualOffBaseline, shopProductUrl, supplierStock, upozornenie, users, variants } from "../src/db/schema.js";
import { ingestCatalog, type ExportFetcher } from "../src/modules/catalog/ingest.js";
import { DEFAULT_SNAPSHOT_LIMITS } from "../src/modules/catalog/validation.js";
import { selectRestockCandidates } from "../src/modules/restock/queries.js";
import { runRestock, setRestockEnabled } from "../src/modules/restock/run.js";
import type { ShoptetImportConfig } from "../src/modules/shoptet-writeback/config.js";
import { resolveUpozornenie } from "../src/modules/upozornenia/service.js";
import { withCleanDb } from "./helpers/db.js";

// Rozhodnutie majiteľa 3. 12. 2026 o ručnom vypnutí: veľkosť, ktorej zásoba klesla na 0, kým ju dodávateľ
// potvrdene mal, vypol niekto iný než dodávateľ — restock ju nezapne a
// Upozornenia ju nahlásia. Celá cesta beží cez skutočný katalógový import
// fixtúry (`restock/manual-off.ts` sa volá z jeho transakcie).

const FIXTURE = readFileSync(
  fileURLToPath(new URL("../src/modules/catalog/fixtures/shoptet-sample.csv", import.meta.url)),
);
const TEST_LIMITS = { ...DEFAULT_SNAPSHOT_LIMITS, minByteSize: 1_000, absoluteMinRows: 10 };

const NOW1 = new Date("2026-12-03T08:20:00Z");
const NOW2 = new Date("2026-12-03T09:20:00Z");
const NOW3 = new Date("2026-12-03T10:20:00Z");
// `internalNote` produktu 4859 vo fixtúre (veľkosti 46…60).
const LINK = "https://www.huntingshop.eu/wild-t-green-nohavice";
const FOREST_LINK = "https://dodavatel.example/forest-1003";
const FOREST_KEY = "0a486205-d9e7-11e0-92ec-e1ef0b66e031";
// Žiadny test nesiahne na skutočný Shoptet — zápis restocku je vždy vlastná implementácia.
const CONFIG: ShoptetImportConfig = {
  loginUrl: "https://example.invalid/admin/",
  importUrl: "https://example.invalid/admin/import-produktov/",
  logUrl: "https://example.invalid/admin/import-produktov/log/",
  user: "test",
  password: "test",
};

/**
 * Nastaví jedno pole jedného záznamu fixtúry priamo v bajtoch (cp1250 → latin1
 * je bajt-na-bajt, takže zvyšok súboru ostáva nedotknutý; „á"/„é" majú v oboch
 * kódovaniach ten istý bajt). Hlavička je bez úvodzoviek, dátové polia sú
 * všetky zacitované (`catalog.md`).
 */
function withField(csv: Buffer, code: string, column: string, value: string): Buffer {
  const text = csv.toString("latin1");
  const headerEnd = text.indexOf("\n");
  const columnIndex = text.slice(0, headerEnd).replace(/\r$/, "").split(";").indexOf(column);
  const start = text.indexOf(`\n"${code}";`) + 1;
  if (columnIndex === -1 || start === 0) throw new Error(`Záznam ${code} alebo stĺpec ${column} sa nenašiel`);
  const bounds = [start];
  let inQuotes = false;
  let i = start;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === ";") bounds.push(i + 1);
    else if (!inQuotes && (ch === "\r" || ch === "\n")) break;
  }
  const from = bounds[columnIndex];
  const to = bounds[columnIndex + 1];
  if (from === undefined || to === undefined) throw new Error(`Záznam ${code} má menej polí, než čaká hlavička`);
  return Buffer.from(`${text.slice(0, from)}"${value}";${text.slice(to)}`, "latin1");
}

let close: (() => Promise<void>) | undefined;
let rawDir: string | undefined;

afterEach(async () => {
  if (close !== undefined) await close();
  close = undefined;
  if (rawDir !== undefined) await rm(rawDir, { recursive: true, force: true });
  rawDir = undefined;
});

function fetcherOf(body: Buffer): ExportFetcher {
  return () => Promise.resolve({ body, sourceLabel: "fixtúra" });
}

it("veľkosť vypnutá, hoci ju dodávateľ má: značka + karta, restock ju nezapne; návrat do predaja značku zruší a kartu zatvorí", async () => {
  const ctx = await withCleanDb();
  close = ctx.close;
  const { db } = ctx;
  rawDir = await mkdtemp(join(tmpdir(), "forestshop-raw-"));
  const ingest = async (body: Buffer, now: Date): Promise<void> => {
    const result = await ingestCatalog(db, { fetchExport: fetcherOf(body), now, rawDir: rawDir ?? "", limits: TEST_LIMITS });
    expect(result.status).toBe("accepted");
  };
  const variant = async (code: string): Promise<{ state: string; manualOffAt: Date | null } | undefined> => {
    const [row] = await db.select({ state: variants.state, manualOffAt: variants.manualOffAt }).from(variants).where(eq(variants.code, code));
    return row;
  };

  // Veľkosti 58 a 60 v tvare obchodu riadeného zásobou: text pri vypredaní
  // „Momentálne vypredané" (vo fixtúre je historické „Predaj výrobku skončil").
  const base = withField(withField(FIXTURE, "4859/58", "availabilityOutOfStock", "Momentálne vypredané"), "4859/60", "availabilityOutOfStock", "Momentálne vypredané");

  // Import 1: 4859/58 a 4859/60 majú zásobu 5 → predávajú sa.
  await ingest(base, NOW1);
  expect(await variant("4859/58")).toEqual({ state: "sellable", manualOffAt: null });

  // Dodávateľ: veľkosť 58 potvrdene má, veľkosť 60 nie.
  const supplierRow = {
    link: LINK,
    host: "www.huntingshop.eu",
    availabilityText: "skladom",
    price: null,
    source: "json_ld" as const,
    ok: true,
    error: null,
    httpStatus: 200,
    checkedAt: NOW2,
    confirmedAt: new Date(NOW2.getTime() - 3_600_000),
  };
  await db.insert(supplierStock).values([
    { ...supplierRow, sizeLabel: "58", availability: "available" },
    { ...supplierRow, sizeLabel: "60", availability: "unavailable" },
  ]);
  // Ochrana pred hromadným označením po zmene odvodenia stavu: 40237/XXL má vo
  // fixtúre zásobu -8 v oboch importoch. Starý stav `sellable` (pravidlo issue
  // 219) sa nesmie brať ako pokles zásoby, aj keď ho dodávateľ potvrdene má.
  await db.update(variants).set({ state: "sellable" }).where(eq(variants.code, "40237/XXL"));
  await db.insert(productSupplierLinkOverrides).values({ productKey: FOREST_KEY, url: FOREST_LINK, updatedAt: NOW1 });
  await db.insert(supplierStock).values({ ...supplierRow, link: FOREST_LINK, host: "dodavatel.example", sizeLabel: "", availability: "available" });

  // Import 2: zásoba 58 aj 60 klesla na 0.
  const dropped = withField(withField(base, "4859/58", "stock", "0"), "4859/60", "stock", "0");
  await ingest(dropped, NOW2);

  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: NOW2 });
  expect(await variant("4859/60")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect(await variant("40237/XXL")).toEqual({ state: "out_of_stock", manualOffAt: null });

  const cards = await db.select().from(upozornenie).where(eq(upozornenie.type, "velkost_vypnuta"));
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({ dedupKey: "velkost-vypnuta:4859/58", source: "appka", link: LINK, resolvedAt: null });

  // Dodávateľ má neskôr aj 60 → restock zapne 60 (vypnutie podľa dodávateľa),
  // nikdy nie ručne vypnutú 58.
  await db.update(supplierStock).set({ availability: "available" }).where(eq(supplierStock.sizeLabel, "60"));
  const { picked } = await selectRestockCandidates(db, NOW2, "stock");
  expect(picked.map((c) => c.variantCode)).toContain("4859/60");
  expect(picked.map((c) => c.variantCode)).not.toContain("4859/58");

  // Import 3: 58 znova predáva (ručne v Shoptete) → značka preč, karta zatvorená.
  await ingest(withField(dropped, "4859/58", "stock", "999999"), NOW3);
  expect(await variant("4859/58")).toEqual({ state: "sellable", manualOffAt: null });
  const [card] = await db.select({ resolvedAt: upozornenie.resolvedAt }).from(upozornenie).where(eq(upozornenie.type, "velkost_vypnuta"));
  expect(card?.resolvedAt).toEqual(NOW3);
});

// Spoločná príprava pre ďalšie testy: čistá DB, import fixtúry, čítanie variantu.
// Automatika je predvolene zapnutá — východisko beží len pri nej.
async function setup(options: { readonly restock?: boolean } = {}): Promise<{
  db: Awaited<ReturnType<typeof withCleanDb>>["db"];
  ingest: (body: Buffer, now: Date) => Promise<void>;
  variant: (code: string) => Promise<{ state: string; manualOffAt: Date | null } | undefined>;
  card: (code: string) => Promise<{ resolvedAt: Date | null; details: string } | undefined>;
}> {
  const ctx = await withCleanDb();
  close = ctx.close;
  const { db } = ctx;
  const dir = await mkdtemp(join(tmpdir(), "forestshop-raw-"));
  rawDir = dir;
  if (options.restock !== false) await setRestockEnabled(db, true, NOW1);
  return {
    db,
    ingest: async (body, now) => {
      const result = await ingestCatalog(db, { fetchExport: fetcherOf(body), now, rawDir: dir, limits: TEST_LIMITS });
      expect(result.status).toBe("accepted");
    },
    variant: async (code) => {
      const [row] = await db.select({ state: variants.state, manualOffAt: variants.manualOffAt }).from(variants).where(eq(variants.code, code));
      return row;
    },
    card: async (code) => {
      const [row] = await db
        .select({ resolvedAt: upozornenie.resolvedAt, details: upozornenie.details })
        .from(upozornenie)
        .where(eq(upozornenie.dedupKey, `velkost-vypnuta:${code}`));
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
  checkedAt: NOW1,
  confirmedAt: new Date(NOW1.getTime() - 3_600_000),
};

const SELLING_58_60 = withField(withField(FIXTURE, "4859/58", "availabilityOutOfStock", "Momentálne vypredané"), "4859/60", "availabilityOutOfStock", "Momentálne vypredané");

// Veľkosti vypnuté PRED nasadením nemajú pokles zásoby — prvý import po
// nasadení ich raz označí podľa stavu (nad novým odvodením), ďalší už nie.
it("východisko: prvý import po nasadení označí vypredanú veľkosť, ktorú dodávateľ má; len raz; ukončenie značku zruší", async () => {
  const { db, ingest, variant, card } = await setup();
  await db.insert(supplierStock).values([
    { ...SUPPLIER_ROW, sizeLabel: "58", availability: "available" },
    { ...SUPPLIER_ROW, sizeLabel: "60", availability: "unavailable" },
  ]);
  const soldOut = withField(withField(SELLING_58_60, "4859/58", "stock", "0"), "4859/60", "stock", "0");

  await ingest(soldOut, NOW1);
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: NOW1 });
  expect(await variant("4859/60")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect((await card("4859/58"))?.details).toContain("už pri nasadení");

  // Dodávateľ má neskôr aj 60 — východisko sa NEZOPAKUJE (žiadny pokles
  // zásoby), takže 60 ostáva kandidátom restocku, 58 nie.
  await db.update(supplierStock).set({ availability: "available" }).where(eq(supplierStock.sizeLabel, "60"));
  await ingest(withField(soldOut, "4859/46", "stock", "6"), NOW2);
  expect(await variant("4859/60")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect(await card("4859/60")).toBeUndefined();
  const { picked } = await selectRestockCandidates(db, NOW2, "stock");
  expect(picked.map((c) => c.variantCode)).toContain("4859/60");
  expect(picked.map((c) => c.variantCode)).not.toContain("4859/58");

  // 58 skončil predaj (skrytá veľkosť) → značka preč, karta zatvorená.
  await ingest(withField(withField(soldOut, "4859/46", "stock", "6"), "4859/58", "variantVisibility", "0"), NOW3);
  expect(await variant("4859/58")).toEqual({ state: "discontinued", manualOffAt: null });
  expect((await card("4859/58"))?.resolvedAt).toEqual(NOW3);
});

// Východisko beží a spotrebuje sa len pri zapnutej
// automatike — import pri vypnutej nič hromadne neoznačí. Bežný pokles zásoby
// sa rozpozná aj pri vypnutej automatike.
it("vypnutá automatika: import východisko nespraví ani nespotrebuje, pokles zásoby sa označí; po zapnutí ďalší import spraví východisko raz", async () => {
  const { db, ingest, variant, card } = await setup({ restock: false });
  await db.insert(supplierStock).values(["58", "60"].map((sizeLabel) => ({ ...SUPPLIER_ROW, sizeLabel, availability: "available" as const })));
  const soldOut58 = withField(SELLING_58_60, "4859/58", "stock", "0");

  await ingest(soldOut58, NOW1);
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect(await card("4859/58")).toBeUndefined();
  expect(await db.select().from(restockManualOffBaseline)).toEqual([]);

  // Skutočný pokles medzi dvoma importmi sa rozpozná aj pri vypnutej automatike.
  const soldOutBoth = withField(soldOut58, "4859/60", "stock", "0");
  await ingest(soldOutBoth, NOW2);
  expect(await variant("4859/60")).toEqual({ state: "out_of_stock", manualOffAt: NOW2 });
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect(await db.select().from(restockManualOffBaseline)).toEqual([]);

  // Zapnutie: ďalší import spraví východisko (58), ďalší už nie.
  await setRestockEnabled(db, true, NOW2);
  await ingest(withField(soldOutBoth, "4859/46", "stock", "6"), NOW3);
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: NOW3 });
  expect((await card("4859/58"))?.details).toContain("už pri nasadení");
  expect(await db.select({ id: restockManualOffBaseline.id }).from(restockManualOffBaseline)).toEqual([{ id: "default" }]);

  await db.update(variants).set({ manualOffAt: null, manualOffSyncedAt: null }).where(eq(variants.code, "4859/58"));
  await ingest(withField(soldOutBoth, "4859/46", "stock", "7"), new Date(NOW3.getTime() + 3_600_000));
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: null });
});

// 0, ktorú zapísala appka (napr. stavový zápis zrušeného „Dodávateľ nemá
// skladom"), nie je ručné vypnutie: východisko ju neoznačí a automatika ju smie zapnúť.
it("východisko vynechá veľkosť, ktorej 0 zapísala appka; veľkosť bez zápisu appky označí", async () => {
  const { db, ingest, variant, card } = await setup({ restock: false });
  await db.insert(supplierStock).values(["58", "60"].map((sizeLabel) => ({ ...SUPPLIER_ROW, sizeLabel, availability: "available" as const })));
  const soldOutBoth = withField(withField(SELLING_58_60, "4859/58", "stock", "0"), "4859/60", "stock", "0");
  await ingest(soldOutBoth, NOW1);
  await db.update(variants).set({ appOffWrittenAt: NOW1 }).where(eq(variants.code, "4859/58"));

  await setRestockEnabled(db, true, NOW2);
  await ingest(withField(soldOutBoth, "4859/46", "stock", "6"), NOW2);
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect(await card("4859/58")).toBeUndefined();
  expect(await variant("4859/60")).toEqual({ state: "out_of_stock", manualOffAt: NOW2 });
  expect((await card("4859/60"))?.details).toContain("už pri nasadení");
  const picked = (await selectRestockCandidates(db, NOW2, "stock")).picked.map((c) => c.variantCode);
  expect(picked).toContain("4859/58");
  expect(picked).not.toContain("4859/60");
});

// Pri jednom sklade automatika nebeží, kým prvý import po
// jej zapnutí nespraví východisko — inak by zapla veľkosti vypnuté ručne pred zapnutím.
it("jeden sklad, zapnutá automatika bez východiska: beh nič nezapíše; po importe zapíše", async () => {
  const { db, ingest, variant } = await setup({ restock: false });
  const soldOutBoth = withField(withField(SELLING_58_60, "4859/58", "stock", "0"), "4859/60", "stock", "0");
  await ingest(soldOutBoth, NOW1);
  await db.insert(supplierStock).values({ ...SUPPLIER_ROW, sizeLabel: "58", availability: "available" });
  await setRestockEnabled(db, true, NOW1);
  const importToShoptet = vi.fn(() =>
    Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" }),
  );

  const stopped = await runRestock({ db, now: new Date(NOW1.getTime() + 600_000), config: CONFIG, importToShoptet });
  expect(stopped).toMatchObject({ status: "stopped" });
  expect(stopped.status === "stopped" ? stopped.reason : "").toContain("čaká sa na prvý import po zapnutí automatiky");
  expect(importToShoptet).not.toHaveBeenCalled();
  expect(await db.select().from(restockEvents)).toEqual([]);

  // Prvý import po zapnutí: východisko (58 vypnutá ručne pred zapnutím ostane vypnutá).
  await ingest(withField(soldOutBoth, "4859/46", "stock", "6"), NOW2);
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: NOW2 });
  await db.insert(supplierStock).values({ ...SUPPLIER_ROW, sizeLabel: "60", availability: "available", checkedAt: NOW2, confirmedAt: new Date(NOW2.getTime() - 3_600_000) });

  const written = await runRestock({ db, now: new Date(NOW2.getTime() + 600_000), config: CONFIG, importToShoptet });
  expect(written).toMatchObject({ status: "ok", codes: ["4859/60"] });
  expect(importToShoptet).toHaveBeenCalled();
  expect(await db.select({ code: restockEvents.variantCode }).from(restockEvents)).toEqual([{ code: "4859/60" }]);
});

// Pokles zásoby po zápise „Nie je skladom" z Párovania je vlastné rozhodnutie
// appky, nie ručné vypnutie — restock ho smie zapnúť ako doteraz.
// Ručná značka produktu (rozhodnutie Párovania) má prednosť pred automatikou
// (rozhodnutie majiteľa 16. 12. 2026): pokles je vlastný zápis appky, značku
// veľkosti nevyrobí, ale automatika veľkosť ani nezapne.
it("pokles zásoby produktu s rozhodnutím Párovania „Dodávateľ nemá skladom“ značku nevyrobí a automatika ho nezapne", async () => {
  const { db, ingest, variant, card } = await setup();
  await ingest(SELLING_58_60, NOW1);
  await db.insert(supplierStock).values({ ...SUPPLIER_ROW, sizeLabel: "58", availability: "available", checkedAt: NOW2, confirmedAt: new Date(NOW2.getTime() - 3_600_000) });
  const [user] = await db
    .insert(users)
    .values({ email: "rozhodca@forestshop.sk", passwordHash: "x", displayName: "Rozhodca", role: "manazer" })
    .returning({ id: users.id });
  const [row] = await db.select({ productKey: variants.productKey }).from(variants).where(eq(variants.code, "4859/58"));
  if (user === undefined || row === undefined) throw new Error("príprava zlyhala");
  await db.insert(pairingDecisions).values({ productKey: row.productKey, status: "unavailable", url: null, decidedBy: user.id, decidedAt: NOW1, updatedAt: NOW1 });

  await ingest(withField(SELLING_58_60, "4859/58", "stock", "0"), NOW2);
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect(await card("4859/58")).toBeUndefined();
  expect((await selectRestockCandidates(db, NOW2, "stock")).picked.map((c) => c.variantCode)).not.toContain("4859/58");
});

// Východisko označí PRESNE to, čo by restock v tej chvíli zapol (spoločné
// `restockEligible` + `soldOutRestockBranch`): nie variant, ktorý feed hlási
// „in stock", ani zmiešaný starý ukončený tvar (text „Predaj skončil" v
// ktoromkoľvek uloženom poli, hoci stav je `out_of_stock`).
it("východisko = podmienky restocku: vynechá feed „in stock“ aj uložený text „Predaj skončil“", async () => {
  const { db, ingest, variant, card } = await setup();
  await db.insert(supplierStock).values(
    ["46", "58", "60"].map((sizeLabel) => ({ ...SUPPLIER_ROW, sizeLabel, availability: "available" as const })),
  );
  await db.insert(shopProductUrl).values({ code: "4859/60", url: "https://www.forestshop.sk/4859/", availability: "in stock", fetchedAt: NOW1 });
  // 46: bežne vypredaná; 58: zmiešaný tvar (availabilityInStock „Predaj
  // skončil", pri zásobe 0 sa zobrazí „Momentálne vypredané"); 60: feed in stock.
  let csv = withField(withField(SELLING_58_60, "4859/46", "availabilityOutOfStock", "Momentálne vypredané"), "4859/46", "stock", "0");
  // „č" v cp1250 je bajt 0xE8 = „è" v latin1, ktorým `withField` zapisuje.
  csv = withField(withField(csv, "4859/58", "stock", "0"), "4859/58", "availabilityInStock", "Predaj skon\u00e8il");
  csv = withField(csv, "4859/60", "stock", "0");

  await ingest(csv, NOW1);
  expect(await variant("4859/46")).toEqual({ state: "out_of_stock", manualOffAt: NOW1 });
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect(await variant("4859/60")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect(await card("4859/58")).toBeUndefined();
  expect(await card("4859/60")).toBeUndefined();
  // Restock ich nezapne tiež — východisko a výber kandidátov sa nerozišli.
  const picked = (await selectRestockCandidates(db, NOW1, "stock")).picked.map((c) => c.variantCode);
  expect(picked).not.toContain("4859/58");
  expect(picked).not.toContain("4859/60");
});

// Rozhodnutie majiteľa 6. 12. 2026: „✓ Vybavené" na karte `velkost_vypnuta`
// = veľkosť sa smie znova predávať. Zruší značku v tej istej transakcii, restock
// ju potom zapne; bez nového poklesu zásoby sa znova neoznačí.
it("Vybavené na karte vypnutej veľkosti zruší značku, restock ju smie zapnúť, ďalší import ju znova neoznačí; iný typ karty variant nemení", async () => {
  const { db, ingest, variant, card } = await setup();
  await ingest(SELLING_58_60, NOW1);
  await db.insert(supplierStock).values({ ...SUPPLIER_ROW, sizeLabel: "58", availability: "available", checkedAt: NOW2, confirmedAt: new Date(NOW2.getTime() - 3_600_000) });
  const dropped = withField(SELLING_58_60, "4859/58", "stock", "0");
  await ingest(dropped, NOW2);
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: NOW2 });
  expect((await card("4859/58"))?.details).toContain("klikni Vybavené");

  const [user] = await db
    .insert(users)
    .values({ email: "operator@forestshop.sk", passwordHash: "x", displayName: "Operátor", role: "manazer" })
    .returning({ id: users.id });
  if (user === undefined) throw new Error("príprava zlyhala");
  // Iný typ karty s rovnakým tvarom kľúča variant nemení (len velkost_vypnuta).
  await db.update(variants).set({ manualOffAt: NOW2 }).where(eq(variants.code, "4859/60"));
  const [other] = await db
    .insert(upozornenie)
    .values({ type: "nevyzdvihnuta_zasielka", source: "appka", title: "iná karta", dedupKey: "velkost-vypnuta:4859/60" })
    .returning({ id: upozornenie.id });
  if (other === undefined) throw new Error("príprava zlyhala");
  expect(await resolveUpozornenie(db, { id: other.id, resolvedByUserId: user.id, now: NOW2 })).toBe(true);
  expect((await variant("4859/60"))?.manualOffAt).toEqual(NOW2);

  const [open] = await db.select({ id: upozornenie.id }).from(upozornenie).where(eq(upozornenie.dedupKey, "velkost-vypnuta:4859/58"));
  if (open === undefined) throw new Error("karta chýba");
  expect(await resolveUpozornenie(db, { id: open.id, resolvedByUserId: user.id, now: NOW3 })).toBe(true);
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect((await selectRestockCandidates(db, NOW3, "stock")).picked.map((c) => c.variantCode)).toContain("4859/58");

  // Ďalší import bez nového poklesu zásoby: značka ani nová karta nevznikne.
  await ingest(withField(dropped, "4859/46", "stock", "6"), NOW3);
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: null });
  const cards = await db.select({ resolvedAt: upozornenie.resolvedAt }).from(upozornenie).where(eq(upozornenie.dedupKey, "velkost-vypnuta:4859/58"));
  expect(cards).toEqual([{ resolvedAt: NOW3 }]);
});

// Restock zapíše do DB zásobu 999999 hneď po potvrdení importu. Katalógový
// import, ktorého export bol stiahnutý PRED týmto zápisom, ešte nesie 0 — to nie
// je ručné vypnutie. Import stiahnutý PO zápise pokles zachytí ako doteraz.
it("restock zapíše, potom import staršieho exportu so zásobou 0: žiadna značka ani karta; novší pokles sa zachytí", async () => {
  const { db, ingest, variant, card } = await setup();
  const start = new Date();
  const at = (ms: number): Date => new Date(start.getTime() + ms);
  const soldOut = withField(SELLING_58_60, "4859/58", "stock", "0");
  // Prvý import (východisko) ešte bez potvrdenia dodávateľa — nič neoznačí.
  await ingest(soldOut, at(-7_200_000));
  await db.insert(supplierStock).values({ ...SUPPLIER_ROW, sizeLabel: "58", availability: "available", checkedAt: at(-3_600_000), confirmedAt: at(-3_600_000) });

  const importToShoptet = vi.fn(() =>
    Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" }),
  );
  const result = await runRestock({ db, now: start, config: CONFIG, importToShoptet });
  expect(result).toMatchObject({ status: "ok", codes: ["4859/58"] });
  const [event] = await db.select({ at: restockEvents.at }).from(restockEvents).where(eq(restockEvents.variantCode, "4859/58"));
  if (event === undefined) throw new Error("restock nezapísal udalosť");
  const writtenAt = event.at.getTime() - start.getTime();

  // Import začal (a export stiahol) minútu PRED potvrdením zápisu restocku.
  await ingest(withField(soldOut, "4859/46", "stock", "6"), at(writtenAt - 60_000));
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: null });
  expect(await card("4859/58")).toBeUndefined();

  // Export po zápise ukáže 999999; keď ju potom niekto vypne, pokles sa zachytí.
  await ingest(withField(withField(soldOut, "4859/46", "stock", "7"), "4859/58", "stock", "999999"), at(writtenAt + 60_000));
  expect(await variant("4859/58")).toEqual({ state: "sellable", manualOffAt: null });
  await ingest(withField(soldOut, "4859/46", "stock", "8"), at(writtenAt + 120_000));
  expect(await variant("4859/58")).toEqual({ state: "out_of_stock", manualOffAt: at(writtenAt + 120_000) });
  expect((await card("4859/58"))?.resolvedAt).toBeNull();
});
