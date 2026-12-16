import { eq, like } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { pairingDecisions, upozornenie, users, variants } from "../src/db/schema.js";
import { setPairingDecision } from "../src/modules/pairing-review/decisions.js";
import { listSizeMarks, setSizeMark } from "../src/modules/pairing-review/size-marks.js";
import { runShoptetWritebackSequence } from "../src/modules/shoptet-writeback/run-writeback-sequence.js";
import { setStateWritebackEnabled } from "../src/modules/shoptet-writeback/state-writeback-settings.js";
import { saveSupplierWarehouseName } from "../src/modules/shoptet-writeback/supplier-warehouse.js";
import { resolveUpozornenie, SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX } from "../src/modules/upozornenia/service.js";
import { insertTestSnapshot } from "./helpers/catalog.js";
import { withCleanDb } from "./helpers/db.js";
import { insertTestVariantForProduct } from "./helpers/orders.js";
import { startShoptetFixture, type ShoptetFixture } from "./helpers/shoptet-fixture.js";

const TEST_TIMEOUT_MS = 180_000; // viac importov cez reálny Chromium proti fixtúre
const NOW = new Date("2026-12-16T10:50:00Z");
const SHOP = "Predajňa Poprad";
const SUPPLIER = "Dodávatelia";

// Model dvoch skladov (rozhodnutie majiteľa 16. 12. 2026): stavový zápis píše
// iba do skladu dodávateľov. Značka veľkosti „Dodávateľ nemá" → 0 len pre tú
// veľkosť; „Predaj skončil" pri kusoch v predajni → iba 0 všade, rozhodnutie
// čaká a karta; po doprodaní sa Predaj skončil dokončí a karta zatvorí.
describe("stavový zápis pri dvoch skladoch: značka veľkosti a Predaj skončil s kusmi v predajni", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let fixture: ShoptetFixture;
  let userId: string;

  beforeEach(async () => {
    ({ db, close: closeDb } = await withCleanDb());
    fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo" });
    fixture.seedPastEntry();
    const [user] = await db
      .insert(users)
      .values({ email: "znacky@forestshop.sk", passwordHash: "x", displayName: "Značky", role: "manazer" })
      .returning({ id: users.id });
    if (user === undefined) throw new Error("testovací používateľ sa nepodarilo vložiť");
    userId = user.id;
    await setStateWritebackEnabled(db, true, new Date("2026-12-01T00:00:00Z"));
    await insertTestSnapshot(db, {
      fetchedAt: new Date("2026-12-16T10:20:00Z"),
      columns: ["code", `stock:${SHOP}`, `stock:${SUPPLIER}`],
      stockWarehouses: [SHOP, SUPPLIER],
    });
    expect(await saveSupplierWarehouseName(db, SUPPLIER, NOW)).toEqual({ ok: true, name: SUPPLIER });
  });

  afterEach(async () => {
    await closeDb();
    await fixture.close();
  });

  function fixtureConfig(): { loginUrl: string; importUrl: string; logUrl: string; user: string; password: string } {
    return {
      loginUrl: `${fixture.baseUrl}/admin/`,
      importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
      logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
      user: "manager",
      password: "tajneheslo",
    };
  }

  async function addSize(productKey: string, code: string, pairCode: string, sizeLabel: string, shop: number, exportRow: number): Promise<void> {
    await insertTestVariantForProduct(db, productKey, code, {
      pairCode,
      sizeLabel,
      exportRow,
      availabilityInStockText: "",
      availabilityOutOfStockText: "",
    });
    await db
      .update(variants)
      .set({ stockByWarehouse: { [SHOP]: shop, [SUPPLIER]: 1000 }, stock: shop + 1000 })
      .where(eq(variants.code, code));
  }

  async function variant(code: string): Promise<typeof variants.$inferSelect> {
    const [row] = await db.select().from(variants).where(eq(variants.code, code));
    if (row === undefined) throw new Error(`variant ${code} chýba`);
    return row;
  }

  function csvLines(csv: string | undefined): string[] {
    return (csv ?? "").replace(/^\uFEFF/, "").split("\r\n").filter((line) => line !== "");
  }

  it(
    "„Dodávateľ nemá“ pri veľkosti: 0 iba pre XL v sklade dodávateľov, DB sklad a súčet, ďalší beh nič; Zrušiť značku vráti automatike",
    async () => {
      await addSize("P2", "P2/L", "1", "L", 0, 1);
      await addSize("P2", "P2/XL", "2", "XL", 0, 2);

      expect(await setSizeMark(db, { productKey: "P2", code: "P2/XL", mark: "off", actorUserId: userId, now: NOW })).toBe("ok");
      expect(await setSizeMark(db, { productKey: "P1", code: "P2/XL", mark: "off", actorUserId: userId, now: NOW })).toBe("not_found");
      const marks = await listSizeMarks(db, "P2");
      expect(marks.map((m) => [m.code, m.marked, m.markPending])).toEqual([
        ["P2/L", false, false],
        ["P2/XL", true, true],
      ]);

      const first = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T10:55:00Z"));
      expect(first.state).toMatchObject({ status: "ok", rowCount: 1 });
      const csvs = fixture.uploadedCsvs();
      expect(csvs).toHaveLength(1);
      expect(csvLines(csvs[0])).toEqual(["code;pairCode;stock:Dodávatelia", "P2/XL;2;0"]);

      const xl = await variant("P2/XL");
      expect(xl.stockByWarehouse).toEqual({ [SHOP]: 0, [SUPPLIER]: 0 });
      expect(xl.stock).toBe(0);
      expect(xl.manualOffSyncedAt).not.toBeNull();
      expect(xl.appOffWrittenAt).not.toBeNull();
      expect((await variant("P2/L")).stockByWarehouse).toEqual({ [SHOP]: 0, [SUPPLIER]: 1000 });

      const second = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T11:55:00Z"));
      expect(second.state).toEqual({ status: "nothing_changed" });
      expect(fixture.uploadedCsvs()).toHaveLength(1);

      expect(await setSizeMark(db, { productKey: "P2", code: "P2/XL", mark: "clear", actorUserId: userId, now: NOW })).toBe("ok");
      const cleared = await variant("P2/XL");
      expect(cleared.manualOffAt).toBeNull();
      expect(cleared.manualOffSyncedAt).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "Predaj skončil s kusmi v predajni: iba 0 všade, karta, rozhodnutie čaká; po doprodaní plný zápis a karta „dokončené po doprodaní“",
    async () => {
      await addSize("P3", "P3/M", "1", "M", 2, 1);
      await addSize("P3", "P3/L", "2", "L", 0, 2);
      await db.insert(pairingDecisions).values({
        productKey: "P3",
        status: "discontinued",
        url: null,
        decidedBy: userId,
        decidedAt: new Date("2026-12-16T10:00:00Z"),
        updatedAt: new Date("2026-12-16T10:00:00Z"),
      });
      const cards = async (): Promise<(typeof upozornenie.$inferSelect)[]> =>
        db.select().from(upozornenie).where(like(upozornenie.dedupKey, `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}%`));
      const decisionSynced = async (): Promise<Date | null> => {
        const [row] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, "P3"));
        return row?.v ?? null;
      };

      const first = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T10:55:00Z"));
      expect(first.state).toMatchObject({ status: "ok", productCount: 0, rowCount: 2 });
      expect(fixture.uploadedCsvs()).toHaveLength(1);
      // Nič neskryť, bez textu, bez detailOnly — iba 0 v sklade dodávateľov.
      expect(csvLines(fixture.uploadedCsvs()[0])).toEqual(["code;pairCode;stock:Dodávatelia", "P3/L;2;0", "P3/M;1;0"]);
      expect(await decisionSynced()).toBeNull();
      const [card] = await cards();
      expect(card).toMatchObject({ type: "predaj_skoncil_kusy", resolvedAt: null, dedupKey: `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}P3` });
      expect(card?.details).toContain("Na predajni sú evidované kusy, over to: M: 2 ks.");
      expect((await variant("P3/M")).stockByWarehouse).toEqual({ [SHOP]: 2, [SUPPLIER]: 0 });
      expect((await variant("P3/M")).stock).toBe(2);

      // Predajňa má stále kusy: zásoba dodávateľov je už 0, nič sa nenahrá, karta ostáva.
      const second = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T11:55:00Z"));
      expect(second.state).toEqual({ status: "nothing_changed" });
      expect(fixture.uploadedCsvs()).toHaveLength(1);
      expect((await cards()).filter((c) => c.resolvedAt === null)).toHaveLength(1);
      expect(await decisionSynced()).toBeNull();

      // Import ukázal 0 v predajni → Predaj skončil sa dokončí a karta zatvorí.
      await db.update(variants).set({ stockByWarehouse: { [SHOP]: 0, [SUPPLIER]: 0 }, stock: 0 }).where(eq(variants.code, "P3/M"));
      const third = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T12:55:00Z"));
      expect(third.state).toMatchObject({ status: "ok", productCount: 1, completedAfterSellOut: ["P3"] });
      const fullWrite = fixture.uploadedCsvs().slice(1).join("\n");
      expect(fullWrite).toContain("Predaj skončil");
      expect(fullWrite).toContain("variantVisibility");
      expect(await decisionSynced()).not.toBeNull();
      const [closed] = await cards();
      expect(closed?.resolvedAt).not.toBeNull();
      expect(closed?.details).toContain("Dokončené po doprodaní");
    },
    TEST_TIMEOUT_MS,
  );

  async function decide(productKey: string): Promise<void> {
    await db.insert(pairingDecisions).values({
      productKey,
      status: "discontinued",
      url: null,
      decidedBy: userId,
      decidedAt: new Date("2026-12-16T10:00:00Z"),
      updatedAt: new Date("2026-12-16T10:00:00Z"),
    });
  }

  async function decisionSyncedAt(productKey: string): Promise<Date | null> {
    const [row] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, productKey));
    return row?.v ?? null;
  }

  // Recenzia, nález 1 (zápis 0 vyprázdni starý text) a nález 8 (staré 999999 v predajni).
  it(
    "zápis 0 pri značke veľkosti aj čakajúcom Predaj skončil vyprázdni starý výslovný text; iný ručný text ostane; 999999 v predajni = kusy neznáme",
    async () => {
      await addSize("P4", "P4/L", "1", "L", 0, 1);
      await db.update(variants).set({ availabilityInStockText: "Skladom", availabilityOutOfStockText: "Momentálne vypredané" }).where(eq(variants.code, "P4/L"));
      expect(await setSizeMark(db, { productKey: "P4", code: "P4/L", mark: "off", actorUserId: userId, now: NOW })).toBe("ok");
      await addSize("P5", "P5/L", "2", "L", 999_999, 2);
      await addSize("P5", "P5/M", "1", "M", 2, 1);
      await db.update(variants).set({ availabilityInStockText: "Do 3 dní" }).where(eq(variants.code, "P5/L"));
      await db.update(variants).set({ availabilityOutOfStockText: "Skladom" }).where(eq(variants.code, "P5/M"));
      await decide("P5");

      const first = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T10:55:00Z"));

      expect(first.state).toMatchObject({ status: "ok", productCount: 0, customAvailabilityTextCodes: ["P5/L"] });
      expect(fixture.uploadedCsvs().map(csvLines)).toEqual([
        ["code;pairCode;stock:Dodávatelia", "P5/L;2;0", "P5/M;1;0", "P4/L;1;0"],
        ["code;availabilityInStock", "P4/L;"],
        ["code;availabilityOutOfStock", "P5/M;", "P4/L;"],
      ]);
      // Predaj skončil čaká (kusy v predajni), značka veľkosti je zapísaná.
      expect(await decisionSyncedAt("P5")).toBeNull();
      expect((await variant("P4/L")).manualOffSyncedAt).not.toBeNull();
      const [card] = await db.select().from(upozornenie).where(eq(upozornenie.dedupKey, `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}P5`));
      expect(card?.details).toContain("L: kusy v predajni neznáme, M: 2 ks");
      expect(card?.details).not.toContain("999999");
    },
    TEST_TIMEOUT_MS,
  );

  // Recenzia, nález 6: dokončenie po doprodaní sa zaloguje aj bez otvorenej karty.
  it(
    "dokončenie Predaj skončil po doprodaní je v completedAfterSellOut aj keď kartu niekto medzitým vybavil",
    async () => {
      await addSize("P6", "P6/M", "1", "M", 2, 1);
      await decide("P6");
      const first = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T10:55:00Z"));
      expect(first.state).toMatchObject({ status: "ok", productCount: 0 });
      const [card] = await db.select().from(upozornenie).where(eq(upozornenie.dedupKey, `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}P6`));
      if (card === undefined) throw new Error("karta chýba");
      expect(await resolveUpozornenie(db, { id: card.id, resolvedByUserId: userId, now: new Date("2026-12-16T11:00:00Z") })).toBe(true);

      await db.update(variants).set({ stockByWarehouse: { [SHOP]: 0, [SUPPLIER]: 0 }, stock: 0 }).where(eq(variants.code, "P6/M"));
      const second = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T11:55:00Z"));

      expect(second.state).toMatchObject({ status: "ok", productCount: 1, completedAfterSellOut: ["P6"] });
      expect(await decisionSyncedAt("P6")).not.toBeNull();
      const cards = await db.select().from(upozornenie).where(eq(upozornenie.dedupKey, `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}P6`));
      expect(cards).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  // Recenzia 3, nález 3: karta vybavená človekom sa každú hodinu nezakladá
  // znova; zmena kusov ju založí znova.
  it(
    "karta „kusy v predajni“ vybavená človekom: ďalší beh ju nezaloží znova, zmena kusov áno",
    async () => {
      await addSize("P7", "P7/M", "1", "M", 2, 1);
      await decide("P7");
      const cards = async (): Promise<(typeof upozornenie.$inferSelect)[]> =>
        db.select().from(upozornenie).where(eq(upozornenie.dedupKey, `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}P7`)).orderBy(upozornenie.createdAt);
      await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T10:55:00Z"));
      const [card] = await cards();
      if (card === undefined) throw new Error("karta chýba");
      expect(await resolveUpozornenie(db, { id: card.id, resolvedByUserId: userId, now: new Date("2026-12-16T11:00:00Z") })).toBe(true);

      expect((await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T11:55:00Z"))).state).toEqual({ status: "nothing_changed" });
      expect(await cards()).toHaveLength(1);

      await db.update(variants).set({ stockByWarehouse: { [SHOP]: 3, [SUPPLIER]: 0 }, stock: 3 }).where(eq(variants.code, "P7/M"));
      await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T12:55:00Z"));
      const after = await cards();
      expect(after).toHaveLength(2);
      expect(after[1]?.resolvedAt).toBeNull();
      expect(after[1]?.details).toContain("M: 3 ks");
    },
    TEST_TIMEOUT_MS,
  );

  // Recenzia 3, nález 4: opakované uloženie toho istého rozhodnutia neskryje
  // čakanie na doprodanie.
  it(
    "Predaj skončil čaká, rovnaké rozhodnutie uložené znova: po doprodaní sa karta zatvorí a dokončenie je v completedAfterSellOut",
    async () => {
      await addSize("P8", "P8/M", "1", "M", 2, 1);
      await decide("P8");
      await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T10:55:00Z"));
      expect(await setPairingDecision(db, { productKey: "P8", status: "discontinued", actorUserId: userId, now: new Date("2026-12-16T11:00:00Z") })).toBe("ok");

      await db.update(variants).set({ stockByWarehouse: { [SHOP]: 0, [SUPPLIER]: 0 }, stock: 0 }).where(eq(variants.code, "P8/M"));
      const second = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T11:55:00Z"));

      expect(second.state).toMatchObject({ status: "ok", productCount: 1, completedAfterSellOut: ["P8"] });
      const [card] = await db.select().from(upozornenie).where(eq(upozornenie.dedupKey, `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}P8`));
      expect(card?.resolvedAt).not.toBeNull();
      expect(card?.details).toContain("Dokončené po doprodaní");
    },
    TEST_TIMEOUT_MS,
  );

  // Recenzia 4, nález 2: vybavená karta „kusy v predajni“ neblokuje kartu
  // nového obdobia rozhodnutia (Zrušiť značku a znova Predaj skončil).
  it(
    "Predaj skončil → karta → Vybavené → Zrušiť značku → znova Predaj skončil s rovnakými kusmi: karta vznikne, po doprodaní sa zatvorí a dokončenie je v completedAfterSellOut",
    async () => {
      await addSize("P9", "P9/M", "1", "M", 2, 1);
      const cards = async (): Promise<(typeof upozornenie.$inferSelect)[]> =>
        db.select().from(upozornenie).where(eq(upozornenie.dedupKey, `${SALE_ENDED_SHOP_STOCK_DEDUP_PREFIX}P9`)).orderBy(upozornenie.createdAt);
      expect(await setPairingDecision(db, { productKey: "P9", status: "discontinued", actorUserId: userId, now: new Date("2026-12-16T10:00:00Z") })).toBe("ok");
      await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T10:55:00Z"));
      const [card] = await cards();
      if (card === undefined) throw new Error("karta chýba");
      expect(await resolveUpozornenie(db, { id: card.id, resolvedByUserId: userId, now: new Date("2026-12-16T11:00:00Z") })).toBe(true);
      expect(await setPairingDecision(db, { productKey: "P9", status: "revert", actorUserId: userId, now: new Date("2026-12-16T11:05:00Z") })).toBe("ok");
      expect(await setPairingDecision(db, { productKey: "P9", status: "discontinued", actorUserId: userId, now: new Date("2026-12-16T11:10:00Z") })).toBe("ok");

      await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T11:55:00Z"));
      const again = await cards();
      expect(again).toHaveLength(2);
      expect(again[1]?.resolvedAt).toBeNull();
      expect(again[1]?.details).toBe(card.details);

      await db.update(variants).set({ stockByWarehouse: { [SHOP]: 0, [SUPPLIER]: 0 }, stock: 0 }).where(eq(variants.code, "P9/M"));
      const sold = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T12:55:00Z"));

      expect(sold.state).toMatchObject({ status: "ok", productCount: 1, completedAfterSellOut: ["P9"] });
      const [, closed] = await cards();
      expect(closed?.resolvedAt).not.toBeNull();
      expect(closed?.details).toContain("Dokončené po doprodaní");
    },
    TEST_TIMEOUT_MS,
  );
});
