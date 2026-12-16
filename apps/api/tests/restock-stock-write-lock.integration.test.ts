import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Database } from "../src/db/client.js";
import { pairingDecisions, products, restockManualOffBaseline, supplierStock, users, variants } from "../src/db/schema.js";
import { runRestock, setRestockEnabled } from "../src/modules/restock/run.js";
import type { ShoptetImportConfig } from "../src/modules/shoptet-writeback/config.js";
import { insertTestSnapshot } from "./helpers/catalog.js";
import { withCleanDb } from "./helpers/db.js";

// Súbeh restocku a stavového zápisu (recenzia, nález 4): ručná značka veľkosti
// alebo rozhodnutie Párovania, ktoré vzniknú medzi výberom kandidátov a
// nahraním do Shoptetu, restock pred nahraním znova vyradí — inak by zapísal
// 1000 cez značku, ktorú stavový zápis práve poslal (0).

const { afterSelect } = vi.hoisted(() => ({ afterSelect: { run: null as null | (() => Promise<void>) } }));

vi.mock("../src/modules/restock/queries.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/modules/restock/queries.js")>();
  return {
    ...actual,
    selectRestockCandidates: async (...args: Parameters<typeof actual.selectRestockCandidates>) => {
      const selected = await actual.selectRestockCandidates(...args);
      await afterSelect.run?.();
      return selected;
    },
  };
});

const NOW = new Date("2026-08-04T04:50:00.000Z");
const LINK = "https://huntingshop.eu/bunda";
const CONFIG: ShoptetImportConfig = {
  loginUrl: "https://example.invalid/admin/",
  importUrl: "https://example.invalid/admin/import-produktov/",
  logUrl: "https://example.invalid/admin/import-produktov/log/",
  user: "test",
  password: "test",
};

let db: Database;
let close: () => Promise<void>;
let snapshotId: string;

beforeEach(async () => {
  ({ db, close } = await withCleanDb());
  snapshotId = await insertTestSnapshot(db, { fetchedAt: NOW });
  await setRestockEnabled(db, true, NOW);
  // Východisko ručných vypnutí pri jednom sklade už prebehlo (inak automatika nebeží).
  await db.insert(restockManualOffBaseline).values({ id: "default", doneAt: NOW });
  await db.insert(supplierStock).values({
    link: LINK,
    host: "huntingshop.eu",
    availability: "available",
    availabilityText: "skladom",
    price: null,
    source: "json_ld",
    ok: true,
    error: null,
    httpStatus: 200,
    checkedAt: NOW,
    confirmedAt: new Date(NOW.getTime() - 3_600_000),
  });
});
afterEach(async () => {
  afterSelect.run = null;
  await close();
});

async function seedVariant(code: string): Promise<void> {
  const productKey = `prod-${code}`;
  await db.insert(products).values({ key: productKey, name: `Produkt ${code}`, supplier: "Dodávateľ", internalNote: LINK, firstSeenAt: NOW, lastSeenAt: NOW, lastSeenSnapshotId: snapshotId });
  await db.insert(variants).values({
    code,
    productKey,
    guid: productKey,
    name: `Produkt ${code}`,
    stock: 0,
    availabilityInStockText: "",
    availabilityOutOfStockText: "",
    availabilityText: "Momentálne vypredané",
    productVisibility: "visible",
    state: "out_of_stock",
    firstSeenAt: NOW,
    lastSeenAt: NOW,
    lastSeenSnapshotId: snapshotId,
  });
}

it("značka veľkosti a rozhodnutie Párovania nastavené medzi výberom a nahraním: tie veľkosti sa nezapíšu", async () => {
  await seedVariant("A1");
  await seedVariant("B1");
  await seedVariant("C1");
  const [user] = await db.insert(users).values({ email: "s@forestshop.sk", passwordHash: "x", displayName: "S", role: "manazer" }).returning({ id: users.id });
  if (user === undefined) throw new Error("príprava zlyhala");
  // Po výbere kandidátov: obsluha klikne „Dodávateľ nemá“ pri A1 a „Dodávateľ nemá skladom“ pri produkte B1.
  afterSelect.run = async () => {
    await db.update(variants).set({ manualOffAt: NOW, manualOffSyncedAt: null }).where(eq(variants.code, "A1"));
    await db.insert(pairingDecisions).values({ productKey: "prod-B1", status: "unavailable", url: null, decidedBy: user.id, decidedAt: NOW, updatedAt: NOW });
  };
  const uploads: string[] = [];
  const importToShoptet = vi.fn((input: { readonly csv: Buffer }) => {
    uploads.push(input.csv.toString("utf8").replace(/^\uFEFF/, ""));
    return Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" });
  });

  const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet });

  expect(result).toMatchObject({ status: "ok", switched: 1, codes: ["C1"] });
  expect(uploads).toEqual(["code;pairCode;stock\r\nC1;;999999\r\n"]);
  const stocks = await db.select({ code: variants.code, stock: variants.stock }).from(variants).orderBy(variants.code);
  expect(stocks).toEqual([
    { code: "A1", stock: 0 },
    { code: "B1", stock: 0 },
    { code: "C1", stock: 999_999 },
  ]);
});
