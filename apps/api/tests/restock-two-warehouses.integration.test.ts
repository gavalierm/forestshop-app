import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/db/client.js";
import { pairingDecisions, products, restockManualOffBaseline, shopProductUrl, supplierStock, upozornenie, users, variants } from "../src/db/schema.js";
import { setPairingDecision } from "../src/modules/pairing-review/decisions.js";
import { selectRestockCandidates } from "../src/modules/restock/queries.js";
import { runRestock, setRestockEnabled } from "../src/modules/restock/run.js";
import type { ShoptetImportConfig } from "../src/modules/shoptet-writeback/config.js";
import { saveSupplierWarehouseName } from "../src/modules/shoptet-writeback/supplier-warehouse.js";
import { resolveUpozornenie, SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX, upsertUpozornenie } from "../src/modules/upozornenia/service.js";
import { insertTestSnapshot } from "./helpers/catalog.js";
import { withCleanDb } from "./helpers/db.js";

// Automatika po veľkostiach pri dvoch skladoch (rozhodnutie majiteľa 16. 12. 2026):
// sklad dodávateľov je vypínač — web dodávateľa „má" → 1000, „nemá" → 0,
// „nevie" → nič. Sklad predajne appka nikdy nezapisuje. Ručná značka
// (veľkosť aj produkt) má prednosť pred automatikou.

const NOW = new Date("2026-12-16T05:00:00Z");
const CONFIG: ShoptetImportConfig = {
  loginUrl: "https://example.invalid/admin/",
  importUrl: "https://example.invalid/admin/import-produktov/",
  logUrl: "https://example.invalid/admin/import-produktov/log/",
  user: "test",
  password: "test",
};
const COLUMN = "stock:Dodávatelia" as const;

describe("automatika po veľkostiach — dva sklady", () => {
  let db: Database;
  let close: () => Promise<void>;
  let snapshotId: string;
  const uploads: string[] = [];
  const importFn = vi.fn((input: { readonly csv: Buffer }) => {
    uploads.push(input.csv.toString("utf8").replace(/^\uFEFF/, ""));
    return Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" });
  });

  beforeEach(async () => {
    ({ db, close } = await withCleanDb());
    uploads.length = 0;
    snapshotId = await insertTestSnapshot(db, { fetchedAt: NOW, columns: ["code", "stock:Predajňa", COLUMN], stockWarehouses: ["Predajňa", "Dodávatelia"] });
    expect(await saveSupplierWarehouseName(db, "Dodávatelia", NOW)).toMatchObject({ ok: true });
    await setRestockEnabled(db, true, NOW);
    // Východisko ručných vypnutí pri viacerých skladoch už prebehlo (inak automatika nebeží).
    await db.insert(restockManualOffBaseline).values({ id: "warehouse", doneAt: NOW });
  });
  afterEach(async () => {
    await close();
  });

  const supplier = async (link: string, over: Partial<typeof supplierStock.$inferInsert> = {}): Promise<void> => {
    await db.insert(supplierStock).values({
      link,
      sizeLabel: "",
      host: "dodavatel.example",
      availability: "available",
      availabilityText: "skladom",
      price: null,
      source: "json_ld",
      ok: true,
      error: null,
      httpStatus: 200,
      checkedAt: NOW,
      confirmedAt: new Date(NOW.getTime() - 3_600_000),
      ...over,
    });
  };

  // Veľkosť produktu s odkazom `link`, zásoba po skladoch (súčet = `stock`).
  const size = async (
    productKey: string,
    code: string,
    link: string,
    shop: number,
    supplierWarehouse: number,
    over: Partial<typeof variants.$inferInsert> = {},
  ): Promise<void> => {
    await db
      .insert(products)
      .values({ key: productKey, name: `Produkt ${productKey}`, supplier: "Dodávateľ", internalNote: link, firstSeenAt: NOW, lastSeenAt: NOW, lastSeenSnapshotId: snapshotId })
      .onConflictDoNothing();
    const stock = shop + supplierWarehouse;
    await db.insert(variants).values({
      code,
      productKey,
      guid: productKey,
      sizeLabel: code.split("/")[1] ?? null,
      name: `Produkt ${productKey}`,
      stock,
      stockByWarehouse: { Predajňa: shop, Dodávatelia: supplierWarehouse },
      availabilityInStockText: "",
      availabilityOutOfStockText: "",
      availabilityText: stock > 0 ? "Skladom" : "Momentálne vypredané",
      productVisibility: "visible",
      state: stock > 0 ? "sellable" : "out_of_stock",
      firstSeenAt: NOW,
      lastSeenAt: NOW,
      lastSeenSnapshotId: snapshotId,
      ...over,
    });
  };

  const row = async (code: string): Promise<typeof variants.$inferSelect | undefined> => {
    const [found] = await db.select().from(variants).where(eq(variants.code, code));
    return found;
  };

  it("L má, XL nemá: L dostane 1000 a XL 0 v sklade dodávateľov, predajňa ostane; „nevie“ nemení nič; DB po zápise", async () => {
    // Web dodávateľa ukazuje veľkosti (riadok na veľkosť).
    await supplier("https://d.example/bunda", { sizeLabel: "L", availability: "available" });
    await supplier("https://d.example/bunda", { sizeLabel: "XL", availability: "unavailable", availabilityText: "nie je skladom" });
    await supplier("https://d.example/bunda", { sizeLabel: "M", availability: "unknown", confirmedAt: null });
    await supplier("https://d.example/bunda", { sizeLabel: "S", availability: "unavailable", ok: false, error: "HTTP 404", httpStatus: 404 });
    // L: predajňa 2 (súčet kladný), dodávateľ 0 → zapnúť aj tak (sklad dodávateľov je vypínač).
    await size("B", "B/L", "https://d.example/bunda", 2, 0);
    // XL: predajňa -1 (nárok), dodávateľ 1000 → vypnúť.
    await size("B", "B/XL", "https://d.example/bunda", -1, 1000);
    await size("B", "B/M", "https://d.example/bunda", 0, 0);
    await size("B", "B/S", "https://d.example/bunda", 0, 1000);

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: importFn });

    expect(result).toMatchObject({ status: "ok", switched: 1, codes: ["B/L"], switchedOff: 1, offCodes: ["B/XL"] });
    expect(uploads).toEqual(["code;pairCode;stock:Dodávatelia\r\nB/L;;1000\r\nB/XL;;0\r\n"]);
    // Po potvrdenom zápise: sklad dodávateľov v DB a súčet skladov; predajňa bez zmeny.
    expect(await row("B/L")).toMatchObject({ stock: 1002, stockByWarehouse: { Predajňa: 2, Dodávatelia: 1000 }, appOffWrittenAt: null });
    const xl = await row("B/XL");
    expect(xl).toMatchObject({ stock: -1, stockByWarehouse: { Predajňa: -1, Dodávatelia: 0 } });
    expect(xl?.appOffWrittenAt).toBeInstanceOf(Date);
    expect(await row("B/M")).toMatchObject({ stockByWarehouse: { Predajňa: 0, Dodávatelia: 0 } });
    expect(await row("B/S")).toMatchObject({ stockByWarehouse: { Predajňa: 0, Dodávatelia: 1000 } });

    // Ďalší beh: všetko už sedí, do Shoptetu nesiahne.
    expect(await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: importFn })).toEqual({ status: "nothing_to_do", overLimit: 0 });
    expect(uploads).toHaveLength(1);
  });

  it("web bez veľkostí (riadok pre celý produkt) platí pre všetky veľkosti; poistky vypínania: staré potvrdenie, feed, ukončená veľkosť, Predaj skončil", async () => {
    await supplier("https://d.example/nema", { availability: "unavailable" });
    await size("N", "N/M", "https://d.example/nema", 0, 1000);
    await size("N", "N/L", "https://d.example/nema", 3, 1000);
    await supplier("https://d.example/ma", { availability: "available" });
    await size("A", "A/M", "https://d.example/ma", 0, 0);
    // Potvrdenie staršie než 48 h.
    await supplier("https://d.example/stare", { availability: "unavailable", confirmedAt: new Date(NOW.getTime() - 49 * 3_600_000) });
    await size("O", "O/M", "https://d.example/stare", 0, 1000);
    // Feed hlási „out of stock" pri veľkosti so zásobou v sklade dodávateľov → rozpor, nevypína sa.
    await supplier("https://d.example/feed", { availability: "unavailable" });
    await size("F", "F/M", "https://d.example/feed", 0, 1000);
    await db.insert(shopProductUrl).values({ code: "F/M", url: "https://www.forestshop.sk/f/", availability: "out of stock", fetchedAt: NOW });
    // Ukončená veľkosť (skrytá aj text „Predaj skončil") sa nemení.
    await supplier("https://d.example/koniec", { availability: "unavailable" });
    await size("K", "K/M", "https://d.example/koniec", 0, 1000, { variantVisibility: "0", state: "discontinued" });
    await size("K", "K/L", "https://d.example/koniec", 0, 1000, { availabilityOutOfStockText: "Predaj skončil" });
    // Ukončený produkt (rozhodnutie Párovania „Predaj skončil").
    await supplier("https://d.example/ukonceny", { availability: "unavailable" });
    await size("U", "U/M", "https://d.example/ukonceny", 0, 1000);
    const [user] = await db.insert(users).values({ email: "a@forestshop.sk", passwordHash: "x", displayName: "A", role: "manazer" }).returning({ id: users.id });
    if (user === undefined) throw new Error("príprava zlyhala");
    await db.insert(pairingDecisions).values({ productKey: "U", status: "discontinued", url: null, decidedBy: user.id, decidedAt: NOW, updatedAt: NOW });

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: importFn });

    expect(result).toMatchObject({ status: "ok", codes: ["A/M"], offCodes: ["N/L", "N/M"] });
    expect(uploads).toEqual(["code;pairCode;stock:Dodávatelia\r\nA/M;;1000\r\nN/L;;0\r\nN/M;;0\r\n"]);
  });

  it("ručná značka má prednosť: označená veľkosť ani produkt s „Dodávateľ nemá skladom“ sa nezapnú, Upozornenia to ukážu; Vybavené značku zruší", async () => {
    const [user] = await db.insert(users).values({ email: "b@forestshop.sk", passwordHash: "x", displayName: "B", role: "manazer" }).returning({ id: users.id });
    if (user === undefined) throw new Error("príprava zlyhala");
    await supplier("https://d.example/znacka", { availability: "available", availabilityText: "skladom 5 ks" });
    // Značka veľkosti (tlačidlo „Dodávateľ nemá", už zapísaná do Shoptetu).
    await size("Z", "Z/M", "https://d.example/znacka", 0, 0, { manualOffAt: new Date(NOW.getTime() - 7_200_000), manualOffSyncedAt: new Date(NOW.getTime() - 7_000_000) });
    await supplier("https://d.example/produkt", { availability: "available" });
    await size("P", "P/M", "https://d.example/produkt", 0, 0);
    await size("P", "P/L", "https://d.example/produkt", 0, 0);
    await db.insert(pairingDecisions).values({ productKey: "P", status: "unavailable", url: null, decidedBy: user.id, decidedAt: NOW, updatedAt: NOW, stateSyncedAt: NOW });

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: importFn });

    expect(result).toEqual({ status: "nothing_to_do", overLimit: 0 });
    expect(uploads).toEqual([]);
    const cards = await db.select().from(upozornenie);
    expect(cards.map((c) => c.dedupKey).sort()).toEqual(["produkt-nema:P", "velkost-vypnuta:Z/M"]);
    expect(cards.every((c) => c.type === "velkost_vypnuta" && c.resolvedAt === null)).toBe(true);
    expect(cards.find((c) => c.dedupKey === "produkt-nema:P")?.details).toContain("L, M");

    // Vybavené = Zrušiť značku: veľkosť aj produkt sa vrátia automatike.
    for (const card of cards) expect(await resolveUpozornenie(db, { id: card.id, resolvedByUserId: user.id, now: NOW })).toBe(true);
    expect((await row("Z/M"))?.manualOffAt).toBeNull();
    expect(await db.select().from(pairingDecisions).where(eq(pairingDecisions.productKey, "P"))).toEqual([]);
    expect((await selectRestockCandidates(db, NOW, COLUMN)).picked.map((c) => c.variantCode)).toEqual(["P/L", "P/M", "Z/M"]);
  });

  // Recenzia, nález 1: starý restock zapisoval availabilityOutOfStock „Skladom".
  // Pri každom zápise 0 sa starý výslovný text vyprázdni tým istým importom ako pri zapnutí.
  it("vypnutie vyprázdni starý výslovný „Skladom“ / „Momentálne vypredané“ v oboch poliach; iný ručný text ostane a ohlási sa", async () => {
    await supplier("https://d.example/vyp", { availability: "unavailable", availabilityText: "nie je skladom" });
    await size("V", "V/M", "https://d.example/vyp", 0, 1000, { availabilityInStockText: "Skladom", availabilityOutOfStockText: "Momentálne vypredané" });
    await size("V", "V/L", "https://d.example/vyp", 0, 1000, { availabilityInStockText: "Do 3 dní", availabilityOutOfStockText: "Skladom" });

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: importFn });

    expect(result).toMatchObject({ status: "ok", switched: 0, offCodes: ["V/L", "V/M"], customAvailabilityTextCodes: ["V/L"], warnings: [] });
    expect(uploads).toEqual([
      "code;pairCode;stock:Dodávatelia\r\nV/L;;0\r\nV/M;;0\r\n",
      "code;availabilityInStock\r\nV/M;\r\n",
      "code;availabilityOutOfStock\r\nV/L;\r\nV/M;\r\n",
    ]);
  });

  // Recenzia, nález 7: Zrušiť značku produktu zatvorí aj jeho karty.
  it("Zrušiť značku produktu zatvorí karty „produkt-nema:“ aj „predaj-skoncil-kusy:“", async () => {
    const [user] = await db.insert(users).values({ email: "c@forestshop.sk", passwordHash: "x", displayName: "C", role: "manazer" }).returning({ id: users.id });
    if (user === undefined) throw new Error("príprava zlyhala");
    await size("R", "R/M", "https://d.example/r", 0, 0);
    await db.insert(pairingDecisions).values({ productKey: "R", status: "unavailable", url: null, decidedBy: user.id, decidedAt: NOW, updatedAt: NOW });
    for (const dedupKey of ["produkt-nema:R", `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}R`, "produkt-nema:INY"]) {
      await upsertUpozornenie(db, { type: "velkost_vypnuta", source: "appka", title: dedupKey, dedupKey, now: NOW });
    }

    expect(await setPairingDecision(db, { productKey: "R", status: "revert", actorUserId: user.id, now: NOW })).toBe("ok");

    const cards = await db.select({ dedupKey: upozornenie.dedupKey, resolvedAt: upozornenie.resolvedAt }).from(upozornenie);
    expect(Object.fromEntries(cards.map((c) => [c.dedupKey, c.resolvedAt]))).toEqual({
      "produkt-nema:R": NOW,
      [`${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}R`]: NOW,
      "produkt-nema:INY": null,
    });
  });
  // Recenzia 2, nález 4: zapínanie a vypínanie majú jeden spoločný strop na beh.
  it("spoločný strop: zapínanie má prednosť, vypínanie dostane zvyšok; počty nad strop sú vo výsledku", async () => {
    await supplier("https://d.example/ma", { availability: "available" });
    for (const code of ["A/M", "A/L", "A/XL"]) await size("A", code, "https://d.example/ma", 0, 0);
    await supplier("https://d.example/nema", { availability: "unavailable" });
    for (const code of ["N/M", "N/L", "N/XL"]) await size("N", code, "https://d.example/nema", 0, 1000);

    // Strop 2: obe miesta zaberie zapínanie, vypínanie čaká celé.
    expect(await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: importFn, limit: 2 })).toMatchObject({
      status: "ok",
      codes: ["A/L", "A/M"],
      overLimit: 1,
      offCodes: [],
      offOverLimit: 3,
    });
    // Strop 4: zvyšné zapnutie a tri vypnutia.
    expect(await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: importFn, limit: 4 })).toMatchObject({
      status: "ok",
      codes: ["A/XL"],
      overLimit: 0,
      offCodes: ["N/L", "N/M", "N/XL"],
      offOverLimit: 0,
    });
    expect(uploads).toEqual([
      "code;pairCode;stock:Dodávatelia\r\nA/L;;1000\r\nA/M;;1000\r\n",
      "code;pairCode;stock:Dodávatelia\r\nA/XL;;1000\r\nN/L;;0\r\nN/M;;0\r\nN/XL;;0\r\n",
    ]);
  });

  // Recenzia 2, nález 5: každá zmena rozhodnutia z „Dodávateľ nemá skladom“ alebo
  // „Predaj skončil“ (nielen Zrušiť značku) zatvorí karty produktu.
  it("zmena rozhodnutia z „Dodávateľ nemá skladom“ / „Predaj skončil“ na iné zatvorí karty produktu; rovnaké rozhodnutie nie", async () => {
    const [user] = await db.insert(users).values({ email: "d@forestshop.sk", passwordHash: "x", displayName: "D", role: "manazer" }).returning({ id: users.id });
    if (user === undefined) throw new Error("príprava zlyhala");
    const decided = { url: null, decidedBy: user.id, decidedAt: NOW, updatedAt: NOW };
    await size("R", "R/M", "https://d.example/r", 0, 0);
    await size("S", "S/M", "https://d.example/s", 0, 0);
    await size("T", "T/M", "https://d.example/t", 0, 0);
    await db.insert(pairingDecisions).values([
      { ...decided, productKey: "R", status: "unavailable" },
      { ...decided, productKey: "S", status: "discontinued" },
      { ...decided, productKey: "T", status: "discontinued" },
    ]);
    const keys = ["R", "S", "T"].flatMap((key) => [`produkt-nema:${key}`, `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}${key}`]);
    for (const dedupKey of keys) await upsertUpozornenie(db, { type: "velkost_vypnuta", source: "appka", title: dedupKey, dedupKey, now: NOW });
    const later = new Date(NOW.getTime() + 60_000);

    expect(await setPairingDecision(db, { productKey: "R", status: "discontinued", actorUserId: user.id, now: later })).toBe("ok");
    expect(await setPairingDecision(db, { productKey: "S", status: "manual", url: "https://d.example/s-novy", actorUserId: user.id, now: later })).toBe("ok");
    expect(await setPairingDecision(db, { productKey: "T", status: "discontinued", actorUserId: user.id, now: later })).toBe("ok");

    const cards = await db.select({ dedupKey: upozornenie.dedupKey, resolvedAt: upozornenie.resolvedAt }).from(upozornenie);
    expect(Object.fromEntries(cards.map((c) => [c.dedupKey, c.resolvedAt]))).toEqual({
      "produkt-nema:R": later,
      [`${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}R`]: later,
      "produkt-nema:S": later,
      [`${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}S`]: later,
      "produkt-nema:T": null,
      [`${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}T`]: null,
    });
  });
});
