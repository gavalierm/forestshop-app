import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { catalogSnapshots, pairingDecisions, upozornenie, users } from "../src/db/schema.js";
import { shoptetWritebackJob } from "../src/modules/scheduler/jobs.js";
import { runShoptetWritebackSequence } from "../src/modules/shoptet-writeback/run-writeback-sequence.js";
import { setStateWritebackEnabled } from "../src/modules/shoptet-writeback/state-writeback-settings.js";
import { SUPPLIER_WAREHOUSE_DEDUP_KEY, saveSupplierWarehouseName } from "../src/modules/shoptet-writeback/supplier-warehouse.js";
import { insertTestSnapshot } from "./helpers/catalog.js";
import { withCleanDb } from "./helpers/db.js";
import { insertTestVariantForProduct } from "./helpers/orders.js";
import { startShoptetFixture, type ShoptetFixture } from "./helpers/shoptet-fixture.js";

const TEST_TIMEOUT_MS = 120_000; // rovnaká rezerva ako shoptet-writeback-sequence.integration.test.ts (reálny Chromium proti fixtúre)
const NOW = new Date("2026-12-16T10:50:00Z");

// E-shop s dvoma skladmi: Shoptet zapíše `stock` do PREDVOLENÉHO skladu =
// predajne. Stavový zápis („Dodávateľ nemá skladom" → zásoba 0) preto smie ísť len do
// `stock:<sklad dodávateľov>`; bez známeho skladu sa nenahrá nič a vznikne karta.
describe("stavový zápis do Shoptetu pri viacerých skladoch", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let fixture: ShoptetFixture;

  beforeEach(async () => {
    ({ db, close: closeDb } = await withCleanDb());
    fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo" });
    fixture.seedPastEntry();
    const [user] = await db
      .insert(users)
      .values({ email: "sklady@forestshop.sk", passwordHash: "x", displayName: "Sklady", role: "manazer" })
      .returning({ id: users.id });
    if (user === undefined) throw new Error("testovací používateľ sa nepodarilo vložiť");
    await setStateWritebackEnabled(db, true, new Date("2026-12-01T00:00:00Z"));
    // Varianty (a s nimi starší prijatý snapshot s jediným `stock`) + rozhodnutie „Dodávateľ nemá skladom".
    // Prázdne texty dostupnosti: test sleduje iba skladový stĺpec, nie vyprázdňovacie fázy.
    await insertTestVariantForProduct(db, "P1", "P1/S", { pairCode: "1", availabilityInStockText: "", availabilityOutOfStockText: "" });
    await db.insert(pairingDecisions).values({
      productKey: "P1",
      status: "unavailable",
      url: null,
      decidedBy: user.id,
      decidedAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    });
    // Posledný prijatý export už má dva sklady.
    await insertTestSnapshot(db, {
      fetchedAt: new Date("2026-12-16T10:20:00Z"),
      columns: ["code", "stock:Predajňa Poprad", "stock:Dodávatelia"],
      stockWarehouses: ["Predajňa Poprad", "Dodávatelia"],
    });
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

  async function openCards(): Promise<(typeof upozornenie.$inferSelect)[]> {
    return db.select().from(upozornenie).where(eq(upozornenie.dedupKey, SUPPLIER_WAREHOUSE_DEDUP_KEY));
  }

  it(
    "bez nastaveného skladu dodávateľov: žiadny import, jedna karta v Upozorneniach, úloha v Plánovači zlyhá",
    async () => {
      const result = await runShoptetWritebackSequence(db, fixtureConfig(), NOW);

      expect(result.state.status).toBe("stopped");
      expect(fixture.uploadedCsvs()).toEqual([]);
      expect(fixture.logEntryCount()).toBe(1); // len seed — nič sa nenahralo
      const [decision] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, "P1"));
      expect(decision?.v).toBeNull();

      const cards = await openCards();
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ type: "sklad_dodavatelov", source: "appka", resolvedAt: null, link: "/?tab=pairing-review" });
      expect(cards[0]?.details).toContain("Predajňa Poprad, Dodávatelia");

      // Ďalší beh (cez úlohu plánovača) kartu len obnoví a NESMIE vyzerať ako úspech.
      const job = shoptetWritebackJob((jobDb, now) => runShoptetWritebackSequence(jobDb, fixtureConfig(), now));
      await expect(job.run(db, new Date("2026-12-16T11:50:00Z"))).rejects.toThrow(/viac skladov/);
      expect(fixture.uploadedCsvs()).toEqual([]);
      expect(await openCards()).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "nastavený sklad, ktorý posledný export nemá: žiadny import a karta",
    async () => {
      // Názov, ktorý posledný export nemá, uloženie samo odmietne (preklep bez diakritiky).
      expect(await saveSupplierWarehouseName(db, "Dodavatelia", NOW)).toMatchObject({ ok: false });
      // Platný názov sa uloží. Obranná vetva: posledný prijatý snapshot ho nemá (brána
      // katalógu by taký export odmietla, tu je snapshot vložený priamo).
      expect(await saveSupplierWarehouseName(db, "Dodávatelia", NOW)).toEqual({ ok: true, name: "Dodávatelia" });
      await insertTestSnapshot(db, {
        fetchedAt: new Date("2026-12-16T10:40:00Z"),
        columns: ["code", "stock:Predajňa Poprad", "stock:Sklad dodávateľov"],
        stockWarehouses: ["Predajňa Poprad", "Sklad dodávateľov"],
      });

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), NOW);

      expect(result.state.status).toBe("stopped");
      expect(fixture.uploadedCsvs()).toEqual([]);
      const cards = await openCards();
      expect(cards).toHaveLength(1);
      expect(cards[0]?.details).toContain("„Dodávatelia\"");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "s nastaveným skladom dodávateľov: nahrané CSV zapisuje zásobu do stock:<sklad>, nikdy do stock, a karta sa zatvorí",
    async () => {
      await runShoptetWritebackSequence(db, fixtureConfig(), NOW); // bez nastavenia → karta
      expect(await openCards()).toHaveLength(1);

      expect(await saveSupplierWarehouseName(db, "Dodávatelia", NOW)).toEqual({ ok: true, name: "Dodávatelia" });
      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T11:50:00Z"));

      expect(result.state).toEqual({ status: "ok", productCount: 1, rowCount: 1, customAvailabilityTextCodes: [] });
      const csvs = fixture.uploadedCsvs();
      expect(csvs).toHaveLength(1);
      const [header, row] = (csvs[0] ?? "").replace(/^\uFEFF/, "").split("\r\n");
      // Tvar riadku „Dodávateľ nemá skladom" podľa `shop-availability/states.ts`: IBA zásoba 0.
      expect(header).toBe("code;pairCode;stock:Dodávatelia");
      expect(header?.split(";")).not.toContain("stock");
      expect(row).toBe("P1/S;1;0");

      const cards = await openCards();
      expect(cards).toHaveLength(1);
      expect(cards[0]?.resolvedAt?.toISOString()).toBe("2026-12-16T11:50:00.000Z");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "premenovaný sklad: novší odmietnutý export s inými skladmi zastaví zápis; nový názov sa dá uložiť",
    async () => {
      expect(await saveSupplierWarehouseName(db, "Dodávatelia", NOW)).toEqual({ ok: true, name: "Dodávatelia" });
      // Shoptet premenoval sklad, brána katalógu export odmietla — posledný prijatý má stále starý názov.
      await insertTestSnapshot(db, {
        fetchedAt: new Date("2026-12-16T10:40:00Z"),
        columns: ["code", "stock:Predajňa Poprad", "stock:Dodávatelia SK"],
        stockWarehouses: ["Predajňa Poprad", "Dodávatelia SK"],
        verdict: "rejected",
        rejectionReason: "V exporte chýba stĺpec stock:Dodávatelia",
      });

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), NOW);

      expect(result.state.status).toBe("stopped");
      expect(fixture.uploadedCsvs()).toEqual([]);
      expect(await openCards()).toHaveLength(1);
      // Nový názov z odmietnutého exportu sa uložiť dá (inak by sa katalóg nedal odblokovať).
      expect(await saveSupplierWarehouseName(db, "Dodávatelia SK", NOW)).toEqual({ ok: true, name: "Dodávatelia SK" });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "novší odmietnutý export so skladmi po prijatom exporte s jedným skladom: žiadny zápis do stock",
    async () => {
      // Posledný prijatý má jediný `stock` (novší než prijatý export so skladmi z beforeEach).
      await insertTestSnapshot(db, { fetchedAt: new Date("2026-12-16T10:30:00Z"), columns: ["code", "stock"] });
      await insertTestSnapshot(db, {
        fetchedAt: new Date("2026-12-16T10:40:00Z"),
        columns: ["code", "stock:Predvolený sklad", "stock:Dodávatelia"],
        stockWarehouses: ["Predvolený sklad", "Dodávatelia"],
        verdict: "rejected",
        rejectionReason: "Export má 10 riadkov, minimum je 1000.",
      });

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), NOW);

      expect(result.state.status).toBe("stopped");
      expect(fixture.uploadedCsvs()).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "znova stiahnutý starší export s jedným skladom (duplikát) zápis zastaví, nikdy nezapíše stock",
    async () => {
      expect(await saveSupplierWarehouseName(db, "Dodávatelia", NOW)).toEqual({ ok: true, name: "Dodávatelia" });
      // Starší prijatý export s jediným `stock`, ktorý duplicitné stiahnutie práve potvrdilo.
      await insertTestSnapshot(db, {
        fetchedAt: new Date("2026-12-16T09:00:00Z"),
        lastConfirmedAt: new Date("2026-12-16T10:45:00Z"),
        columns: ["code", "stock"],
      });

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), NOW);

      expect(result.state.status).toBe("stopped");
      expect(fixture.uploadedCsvs()).toEqual([]);
      expect(await openCards()).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "odmietnutý nečitateľný export (bez hlavičky) po prijatom exporte s jedným skladom: žiadny zápis do stock",
    async () => {
      await insertTestSnapshot(db, { fetchedAt: new Date("2026-12-16T10:30:00Z"), columns: ["code", "stock"] });
      await insertTestSnapshot(db, {
        fetchedAt: new Date("2026-12-16T10:40:00Z"),
        columns: [],
        verdict: "rejected",
        rejectionReason: "Export sa nedal prečítať.",
      });

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), NOW);

      expect(result.state.status).toBe("stopped");
      expect(fixture.uploadedCsvs()).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "po odmietnutom exporte sa zápis obnoví, keď ďalšie stiahnutie potvrdí posledný prijatý export (duplikát)",
    async () => {
      expect(await saveSupplierWarehouseName(db, "Dodávatelia", NOW)).toEqual({ ok: true, name: "Dodávatelia" });
      await insertTestSnapshot(db, {
        fetchedAt: new Date("2026-12-16T10:30:00Z"),
        columns: [],
        verdict: "rejected",
        rejectionReason: "Export sa nedal prečítať.",
      });
      expect((await runShoptetWritebackSequence(db, fixtureConfig(), NOW)).state.status).toBe("stopped");

      // Ďalšie stiahnutie je zhodné s prijatým exportom z 10:20 — duplikát mu posunie potvrdenie.
      await db.update(catalogSnapshots).set({ lastConfirmedAt: new Date("2026-12-16T11:20:00Z") }).where(eq(catalogSnapshots.fetchedAt, new Date("2026-12-16T10:20:00Z")));
      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T11:50:00Z"));

      expect(result.state).toMatchObject({ status: "ok" });
      const [header] = (fixture.uploadedCsvs()[0] ?? "").replace(/^\uFEFF/, "").split("\r\n");
      expect(header?.split(";")).toContain("stock:Dodávatelia");
      expect(header?.split(";")).not.toContain("stock");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "zoznam produktov sa dlho nepodarilo stiahnuť (posledná kontrola staršia než 3 hodiny): žiadny zápis",
    async () => {
      expect(await saveSupplierWarehouseName(db, "Dodávatelia", NOW)).toEqual({ ok: true, name: "Dodávatelia" });

      // Posledná kontrola exportu bola o 10:20; o 13:50 je stará 3,5 hodiny.
      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-12-16T13:50:00Z"));

      expect(result.state.status).toBe("stopped");
      expect(fixture.uploadedCsvs()).toEqual([]);
      const cards = await openCards();
      expect(cards[0]?.details).toContain("nepodarilo stiahnuť");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "znova stiahnutý starší export s rovnakými skladmi zápis nezastaví",
    async () => {
      expect(await saveSupplierWarehouseName(db, "Dodávatelia", NOW)).toEqual({ ok: true, name: "Dodávatelia" });
      await insertTestSnapshot(db, {
        fetchedAt: new Date("2026-12-16T09:00:00Z"),
        lastConfirmedAt: new Date("2026-12-16T10:45:00Z"),
        columns: ["code", "stock:Predajňa Poprad", "stock:Dodávatelia"],
        stockWarehouses: ["Dodávatelia", "Predajňa Poprad"],
      });

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), NOW);

      expect(result.state).toMatchObject({ status: "ok" });
      const [header] = (fixture.uploadedCsvs()[0] ?? "").replace(/^\uFEFF/, "").split("\r\n");
      expect(header?.split(";")).toContain("stock:Dodávatelia");
    },
    TEST_TIMEOUT_MS,
  );
});
