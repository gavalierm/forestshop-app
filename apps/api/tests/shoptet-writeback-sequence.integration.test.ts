import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { pairingDecisions, productSupplierLinkOverrides, users } from "../src/db/schema.js";
import { runShoptetWritebackSequence } from "../src/modules/shoptet-writeback/run-writeback-sequence.js";
import { setStateWritebackEnabled } from "../src/modules/shoptet-writeback/state-writeback-settings.js";
import { withCleanDb } from "./helpers/db.js";
import { insertTestVariantForProduct } from "./helpers/orders.js";
import { startShoptetFixture, type ShoptetFixture } from "./helpers/shoptet-fixture.js";

const TEST_TIMEOUT_MS = 120_000; // issue 460: realny Chromium (~16 s baseline) proti fixture + premenlivy CI runner — rezerva ~8x, nie band-aid (merane zo surodencov, nie odhad)

// issue 387 E7: `runShoptetWritebackSequence` is what the `:50` scheduler
// job now runs — a REAL fixture (not a hand-rolled fake) so both writeback
// paths (linkový + stavový) exercise the exact same Playwright/Log
// attribution machinery a production run does, one after the other against
// the SAME accumulating Log, exactly like production.
describe("runShoptetWritebackSequence (end-to-end proti fixture)", () => {
  let db: Database;
  let closeDb: () => Promise<void>;
  let fixture: ShoptetFixture;
  let userId: string;

  beforeEach(async () => {
    ({ db, close: closeDb } = await withCleanDb());
    fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo" });
    fixture.seedPastEntry();
    const [row] = await db
      .insert(users)
      .values({ email: "rozhodca@forestshop.sk", passwordHash: "x", displayName: "Rozhodca", role: "manazer" })
      .returning({ id: users.id });
    if (row === undefined) throw new Error("testovací používateľ sa nepodarilo vložiť");
    userId = row.id;
  });

  afterEach(async () => {
    await closeDb();
    await fixture.close();
  });

  function fixtureConfig(): {
    loginUrl: string;
    importUrl: string;
    logUrl: string;
    user: string;
    password: string;
  } {
    return {
      loginUrl: `${fixture.baseUrl}/admin/`,
      importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
      logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
      user: "manager",
      password: "tajneheslo",
    };
  }

  it(
    "state writeback disabled (default) — only the link import runs, state stays 'disabled'",
    async () => {
      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-02-01T00:00:00Z"));
      expect(result).toEqual({ link: { status: "nothing_changed" }, state: { status: "disabled" } });
      expect(fixture.logEntryCount()).toBe(1); // only the seed
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "state writeback enabled — runs BOTH imports as TWO separate uploads against the same Log, and sets stateSyncedAt only on confirmed success",
    async () => {
      await setStateWritebackEnabled(db, true, new Date("2026-01-01T00:00:00Z"));
      await insertTestVariantForProduct(db, "P1", "P1/S", { pairCode: "1" });
      await db
        .insert(productSupplierLinkOverrides)
        .values({ productKey: "P1", url: "https://x.example/p1", updatedAt: new Date("2026-01-01T00:00:00Z") });
      // bez uložených textov — tento test overuje iba dva samostatné importy (vyprázdnenie má vlastný test nižšie)
      await insertTestVariantForProduct(db, "P2", "P2", { availabilityInStockText: "", availabilityOutOfStockText: "" });
      await db.insert(pairingDecisions).values({
        productKey: "P2",
        status: "unavailable",
        url: null,
        decidedBy: userId,
        decidedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      });

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-02-01T00:00:00Z"));
      expect(result).toEqual({
        link: { status: "ok", productCount: 1, variantLinkCount: 0, rowCount: 1 },
        state: { status: "ok", productCount: 1, rowCount: 1, customAvailabilityTextCodes: [] },
      });
      // TWO separate uploads happened — one per import, never a combined file.
      expect(fixture.logEntryCount()).toBe(3); // seed + link + state
      // bežné importy (odkaz aj „Nie je skladom") NIKDY s voľbou prázdnych hodnôt
      expect(fixture.imports().map((i) => i.applyEmptyValues)).toEqual([false, false]);

      const [link] = await db
        .select({ syncedAt: productSupplierLinkOverrides.syncedAt })
        .from(productSupplierLinkOverrides)
        .where(eq(productSupplierLinkOverrides.productKey, "P1"));
      expect(link?.syncedAt?.toISOString()).toBe("2026-02-01T00:00:00.000Z");

      const [decision] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, "P2"));
      expect(decision?.v?.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a hard failure on the LINK import does not block the STATE import from being attempted — the two are independent",
    async () => {
      await setStateWritebackEnabled(db, true, new Date("2026-01-01T00:00:00Z"));
      await insertTestVariantForProduct(db, "P3", "P3", {});
      await db
        .insert(productSupplierLinkOverrides)
        .values({ productKey: "P3", url: "https://x.example/p3", updatedAt: new Date("2026-01-01T00:00:00Z") });
      await insertTestVariantForProduct(db, "P4", "P4", {});
      await db.insert(pairingDecisions).values({
        productKey: "P4",
        status: "discontinued",
        url: null,
        decidedBy: userId,
        decidedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      });
      fixture.setOutcome("hard-error");

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-02-01T00:00:00Z"));
      expect(result.link.status).toBe("failed");
      expect(result.state.status).toBe("failed");
      // BOTH imports were actually attempted (seed + 2 failed attempts) —
      // the state import was never skipped because the link one failed.
      expect(fixture.logEntryCount()).toBe(3);

      const [link] = await db
        .select({ syncedAt: productSupplierLinkOverrides.syncedAt })
        .from(productSupplierLinkOverrides)
        .where(eq(productSupplierLinkOverrides.productKey, "P3"));
      expect(link?.syncedAt).toBeNull();
      const [decision] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, "P4"));
      expect(decision?.v).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a HARD failure (thrown exception, not a soft ok:false Log result) on the LINK import genuinely does NOT prevent the STATE import from being attempted",
    async () => {
      // review finding: the previous test above only proved independence for
      // a SOFT failure (fixture.setOutcome("hard-error") still completes the
      // HTTP round-trip and returns a Log page with error TEXT, which
      // runShoptetImport parses into an ordinary {ok:false} return — it never
      // throws). A genuine HARD failure (ensureSafeSettings throwing because
      // the safe-mode radio is missing, playwright-import.ts) rejects the
      // whole promise — this test proves the SECOND (state) import call
      // still genuinely runs when that happens on the FIRST (link) call.
      await setStateWritebackEnabled(db, true, new Date("2026-01-01T00:00:00Z"));
      await insertTestVariantForProduct(db, "P5", "P5", {});
      await db
        .insert(productSupplierLinkOverrides)
        .values({ productKey: "P5", url: "https://x.example/p5", updatedAt: new Date("2026-01-01T00:00:00Z") });
      await insertTestVariantForProduct(db, "P6", "P6", { availabilityInStockText: "", availabilityOutOfStockText: "" });
      await db.insert(pairingDecisions).values({
        productKey: "P6",
        status: "unavailable",
        url: null,
        decidedBy: userId,
        decidedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      });
      fixture.failNextImportFormOnce(); // trips ONLY the link import (runs first)

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-02-01T00:00:00Z"));

      // LINK hard-failed (converted to a "failed" result, never thrown out of
      // the sequence) — nothing was ever uploaded for it (fail-closed,
      // ensureSafeSettings throws BEFORE the file is submitted).
      expect(result.link.status).toBe("failed");
      if (result.link.status === "failed") {
        expect(result.link.errorDetail).toMatch(/bezpečn/i);
      }
      // STATE genuinely ran (was NOT skipped because link threw) and
      // succeeded — the one-shot fixture toggle only affected the FIRST
      // import page load, not the second.
      expect(result.state).toEqual({ status: "ok", productCount: 1, rowCount: 1, customAvailabilityTextCodes: [] });
      // Exactly ONE real upload happened (the state one) — seed + state.
      expect(fixture.logEntryCount()).toBe(2);

      const [decision] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, "P6"));
      expect(decision?.v?.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    },
    TEST_TIMEOUT_MS,
  );

  // Riadky s rôznymi stĺpcami (vypredané vs. ukončené s variantVisibility a
  // productVisibility) nemôžu byť v jednom súbore — idú ako dva importy a
  // každá skupina sa označí po svojom potvrdenom úspechu.
  it(
    "state rows with different column sets go as SEPARATE imports, each product marked after its own success",
    async () => {
      await setStateWritebackEnabled(db, true, new Date("2026-01-01T00:00:00Z"));
      await insertTestVariantForProduct(db, "P7", "P7", {});
      await insertTestVariantForProduct(db, "P8", "P8/S", { pairCode: "8", sizeLabel: "S" });
      await insertTestVariantForProduct(db, "P8", "P8/M", { pairCode: "8", sizeLabel: "M" });
      const at = new Date("2026-01-01T00:00:00Z");
      await db.insert(pairingDecisions).values([
        { productKey: "P7", status: "unavailable", url: null, decidedBy: userId, decidedAt: at, updatedAt: at },
        { productKey: "P8", status: "discontinued", url: null, decidedBy: userId, decidedAt: at, updatedAt: at },
      ]);

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-02-01T00:00:00Z"));
      // P7 má predvolený uložený availabilityOutOfStock „Není skladem" — iný ručný text, ohlási sa
      expect(result.state).toEqual({ status: "ok", productCount: 2, rowCount: 3, customAvailabilityTextCodes: ["P7"] });
      // seed + 4 stavové importy (linkový nemá čo zapísať): vypredané P7,
      // ukončené P8 fáza 1 (jediná viditeľná veľkosť), fáza 2 (skrytie
      // ostatných), vyprázdnenie availabilityInStock (P7 so starým „Skladom",
      // P8 s akýmkoľvek textom) v jednom importe
      expect(fixture.logEntryCount()).toBe(5);
      // Obe veľkosti dnes viditeľné, rovnaké poradie v exporte → prvá podľa kódu (P8/M).
      expect(fixture.imports()).toEqual([
        // rozhodnutie majiteľa 7. 12. 2026: vypredané = IBA zásoba, žiadny text
        { csv: "code;pairCode;stock\r\nP7;;0\r\n", applyEmptyValues: false },
        { csv: "code;pairCode;productVisibility;variantVisibility;stock;availabilityOutOfStock\r\nP8/M;8;detailOnly;1;0;Predaj skončil\r\n", applyEmptyValues: false },
        { csv: "code;pairCode;productVisibility;variantVisibility;stock;availabilityOutOfStock\r\nP8/S;8;detailOnly;0;0;Predaj skončil\r\n", applyEmptyValues: false },
        // IBA vyprázdňovací import so zapnutou voľbou prázdnych hodnôt a IBA code;availabilityInStock
        { csv: "code;availabilityInStock\r\nP7;\r\nP8/M;\r\nP8/S;\r\n", applyEmptyValues: true },
      ]);

      const decisions = await db.select({ productKey: pairingDecisions.productKey, v: pairingDecisions.stateSyncedAt }).from(pairingDecisions);
      expect(decisions.map((d) => [d.productKey, d.v?.toISOString()]).sort()).toEqual([
        ["P7", "2026-02-01T00:00:00.000Z"],
        ["P8", "2026-02-01T00:00:00.000Z"],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  // „Už sa nebude predávať" vo fázach: keď zlyhá zviditeľnenie jedinej
  // viditeľnej veľkosti, skrytie ostatných ani vyprázdnenie sa NESMIE poslať
  // (produkt by nemal žiadnu viditeľnú veľkosť → HTTP 404) a produkt sa neoznačí.
  it(
    "discontinued: failed phase 1 (the visible size) never sends phase 2 (hiding) nor phase 3 and marks nothing",
    async () => {
      await setStateWritebackEnabled(db, true, new Date("2026-01-01T00:00:00Z"));
      await insertTestVariantForProduct(db, "P9", "P9/S", { pairCode: "9", sizeLabel: "S" });
      await insertTestVariantForProduct(db, "P9", "P9/M", { pairCode: "9", sizeLabel: "M" });
      const at = new Date("2026-01-01T00:00:00Z");
      await db.insert(pairingDecisions).values({ productKey: "P9", status: "discontinued", url: null, decidedBy: userId, decidedAt: at, updatedAt: at });
      fixture.failImportWhenCsvContainsCode("P9/M"); // obe viditeľné, prvá podľa kódu je M → fáza 1

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-02-01T00:00:00Z"));
      expect(result.state.status).toBe("failed");
      expect(fixture.logEntryCount()).toBe(2); // seed + fáza 1, fáza 2 ani 3 sa neposlala
      const [decision] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, "P9"));
      expect(decision?.v).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "discontinued: failed phase 2 (hiding) skips phase 3 and leaves the product unmarked so the next run sends all phases again",
    async () => {
      await setStateWritebackEnabled(db, true, new Date("2026-01-01T00:00:00Z"));
      await insertTestVariantForProduct(db, "P10", "P10/S", { pairCode: "10", sizeLabel: "S" });
      await insertTestVariantForProduct(db, "P10", "P10/M", { pairCode: "10", sizeLabel: "M" });
      const at = new Date("2026-01-01T00:00:00Z");
      await db.insert(pairingDecisions).values({ productKey: "P10", status: "discontinued", url: null, decidedBy: userId, decidedAt: at, updatedAt: at });
      fixture.failImportWhenCsvContainsCode("P10/S"); // skrývaná veľkosť → fáza 2

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-02-01T00:00:00Z"));
      expect(result.state.status).toBe("failed");
      expect(fixture.logEntryCount()).toBe(3); // seed + fáza 1 + fáza 2, fáza 3 sa neposlala
      const [decision] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, "P10"));
      expect(decision?.v).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  // Tretia fáza (rozhodnutie majiteľa 5. 12. 2026): vyprázdnenie
  // availabilityInStock samostatným importom s applyEmptyValues 1. Kým
  // neprejde, produkt sa neoznačí a ďalší beh pošle všetky fázy znova.
  it(
    "discontinued: failed phase 3 (clearing availabilityInStock) leaves the product unmarked",
    async () => {
      await setStateWritebackEnabled(db, true, new Date("2026-01-01T00:00:00Z"));
      await insertTestVariantForProduct(db, "P11", "P11/S", { pairCode: "11", sizeLabel: "S", variantVisibility: "1", exportRow: 1 });
      await insertTestVariantForProduct(db, "P11", "P11/M", { pairCode: "11", sizeLabel: "M", variantVisibility: "0", exportRow: 2, availabilityInStockText: "" });
      const at = new Date("2026-01-01T00:00:00Z");
      await db.insert(pairingDecisions).values({ productKey: "P11", status: "discontinued", url: null, decidedBy: userId, decidedAt: at, updatedAt: at });
      // Hlavičku „availabilityInStock" nesie iba CSV tretej fázy (fázy 1 a 2 ho neposielajú).
      fixture.failImportWhenCsvContainsCode("availabilityInStock");

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-02-01T00:00:00Z"));
      expect(result.state.status).toBe("failed");
      expect(fixture.logEntryCount()).toBe(4); // seed + fáza 1 + fáza 2 + fáza 3
      // vyprázdňuje sa LEN variant s neprázdnym uloženým textom (P11/S)
      expect(fixture.imports().at(-1)).toEqual({ csv: "code;availabilityInStock\r\nP11/S;\r\n", applyEmptyValues: true });
      expect(fixture.imports().slice(0, -1).every((i) => !i.applyEmptyValues)).toBe(true);
      const [decision] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, "P11"));
      expect(decision?.v).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "discontinued: phase 3 is skipped when every stored availabilityInStock text is already empty",
    async () => {
      await setStateWritebackEnabled(db, true, new Date("2026-01-01T00:00:00Z"));
      await insertTestVariantForProduct(db, "P12", "P12", { availabilityInStockText: "" });
      const at = new Date("2026-01-01T00:00:00Z");
      await db.insert(pairingDecisions).values({ productKey: "P12", status: "discontinued", url: null, decidedBy: userId, decidedAt: at, updatedAt: at });

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-02-01T00:00:00Z"));
      expect(result.state).toEqual({ status: "ok", productCount: 1, rowCount: 1, customAvailabilityTextCodes: [] });
      expect(fixture.imports()).toEqual([
        { csv: "code;pairCode;productVisibility;stock;availabilityOutOfStock\r\nP12;;detailOnly;0;Predaj skončil\r\n", applyEmptyValues: false },
      ]);
      const [decision] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, "P12"));
      expect(decision?.v?.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    },
    TEST_TIMEOUT_MS,
  );
  // Rozhodnutie majiteľa 7. 12. 2026: výslovný „Skladom" / „Momentálne
  // vypredané" je starý tvar — pri zápise riadka ho vyprázdnia DVA samostatné
  // importy (jeden stĺpec dostupnosti na import, applyEmptyValues 1); iný ručný
  // text ostane a ohlási sa. applyEmptyValues 1 ide IBA s vyprázdňovacím importom.
  it(
    "„Nie je skladom“: main import carries only the stock, then clears both availability fields in two separate applyEmptyValues imports and reports a manual text",
    async () => {
      await setStateWritebackEnabled(db, true, new Date("2026-01-01T00:00:00Z"));
      await insertTestVariantForProduct(db, "PQ", "PQ/S", { pairCode: "7", sizeLabel: "S", availabilityInStockText: "Skladom", availabilityOutOfStockText: "Momentálne vypredané" });
      await insertTestVariantForProduct(db, "PQ", "PQ/M", { pairCode: "7", sizeLabel: "M", availabilityInStockText: "Do 3 dní", availabilityOutOfStockText: "Momentálne vypredané" });
      await insertTestVariantForProduct(db, "PQ", "PQ/L", { pairCode: "7", sizeLabel: "L", availabilityInStockText: "", availabilityOutOfStockText: "" });
      const at = new Date("2026-01-01T00:00:00Z");
      await db.insert(pairingDecisions).values({ productKey: "PQ", status: "unavailable", url: null, decidedBy: userId, decidedAt: at, updatedAt: at });

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-02-01T00:00:00Z"));
      expect(result.state).toEqual({ status: "ok", productCount: 1, rowCount: 3, customAvailabilityTextCodes: ["PQ/M"] });
      expect(fixture.imports()).toEqual([
        { csv: "code;pairCode;stock\r\nPQ/L;7;0\r\nPQ/M;7;0\r\nPQ/S;7;0\r\n", applyEmptyValues: false },
        { csv: "code;availabilityInStock\r\nPQ/S;\r\n", applyEmptyValues: true },
        { csv: "code;availabilityOutOfStock\r\nPQ/M;\r\nPQ/S;\r\n", applyEmptyValues: true },
      ]);
      // applyEmptyValues 1 ide PRÁVE s vyprázdňovacími importmi (code + jeden stĺpec dostupnosti), nikdy inak.
      for (const upload of fixture.imports()) {
        expect(upload.applyEmptyValues).toBe(/^code;availability(In|OutOf)Stock\r\n/.test(upload.csv));
      }
      const [decision] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, "PQ"));
      expect(decision?.v?.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "„Nie je skladom“: a failed availabilityOutOfStock clearing import leaves the product unmarked",
    async () => {
      await setStateWritebackEnabled(db, true, new Date("2026-01-01T00:00:00Z"));
      await insertTestVariantForProduct(db, "PR", "PR", { availabilityInStockText: "Skladom", availabilityOutOfStockText: "Momentálne vypredané" });
      const at = new Date("2026-01-01T00:00:00Z");
      await db.insert(pairingDecisions).values({ productKey: "PR", status: "unavailable", url: null, decidedBy: userId, decidedAt: at, updatedAt: at });
      // Hlavičku „availabilityOutOfStock" nesie iba vyprázdňovací import (vypredaný riadok nesie iba zásobu).
      fixture.failImportWhenCsvContainsCode("availabilityOutOfStock");

      const result = await runShoptetWritebackSequence(db, fixtureConfig(), new Date("2026-02-01T00:00:00Z"));
      expect(result.state.status).toBe("failed");
      expect(fixture.imports().map((i) => [i.csv.split("\r\n")[0], i.applyEmptyValues])).toEqual([
        ["code;pairCode;stock", false],
        ["code;availabilityInStock", true],
        ["code;availabilityOutOfStock", true],
      ]);
      const [decision] = await db.select({ v: pairingDecisions.stateSyncedAt }).from(pairingDecisions).where(eq(pairingDecisions.productKey, "PR"));
      expect(decision?.v).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );
});
