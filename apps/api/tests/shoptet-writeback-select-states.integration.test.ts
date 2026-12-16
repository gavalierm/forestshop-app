import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { pairingDecisions, products, users } from "../src/db/schema.js";
import { selectChangedStateDecisions } from "../src/modules/shoptet-writeback/select-states.js";
import { insertTestSnapshot } from "./helpers/catalog.js";
import { withCleanDb } from "./helpers/db.js";
import { insertTestVariantForProduct } from "./helpers/orders.js";

// Rozhodnutie majiteľa 7. 12. 2026: vypredané nesie IBA zásobu (text prepne Shoptet sám).
const SOLD_OUT = { stock: 0 };
// Rozhodnutie majiteľa 5. 12. 2026: availabilityInStock prázdne = v stavovom riadku sa neposiela.
const SALE_ENDED = { stock: 0, availabilityOutOfStock: "Predaj skončil" };

// issue 387 E7: mirror `shoptet-writeback-select.integration.test.ts` (issue
// 122's `selectChangedSupplierLinks`), teraz nad `pairing_decision`'s
// terminálne stavy (unavailable/discontinued) namiesto `product_supplier_
// link_override`.

describe("selectChangedStateDecisions", () => {
  let db: Database;
  let close: () => Promise<void>;
  let userId: string;

  beforeEach(async () => {
    ({ db, close } = await withCleanDb());
    const [row] = await db
      .insert(users)
      .values({ email: "rozhodca@forestshop.sk", passwordHash: "x", displayName: "Rozhodca", role: "manazer" })
      .returning({ id: users.id });
    if (row === undefined) throw new Error("testovací používateľ sa nepodarilo vložiť");
    userId = row.id;
  });

  afterEach(async () => {
    await close();
  });

  it("returns no rows when there are no decisions at all", async () => {
    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.productKeys).toEqual([]);
    expect(result.rows).toEqual([]);
  });

  it("„Nie je skladom“: ONE vypredaný row per variant, never productVisibility", async () => {
    await insertTestVariantForProduct(db, "P1", "P1/S", { pairCode: "1001" });
    await insertTestVariantForProduct(db, "P1", "P1/M", { pairCode: "1002" });
    await db.insert(pairingDecisions).values({
      productKey: "P1",
      status: "unavailable",
      url: null,
      decidedBy: userId,
      decidedAt: new Date("2026-01-02T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z"),
    });

    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.productKeys).toEqual(["P1"]);
    expect(result.rows).toHaveLength(2);
    expect(result.rows).toEqual(
      expect.arrayContaining([
        { productKey: "P1", code: "P1/S", pairCode: "1001", ...SOLD_OUT },
        { productKey: "P1", code: "P1/M", pairCode: "1002", ...SOLD_OUT },
      ]),
    );
  });

  // Ukončená VEĽKOSŤ (skrytá veľkosť / uložený text „Predaj skončil") sa
  // nedotkne — inak by sa jej prepísal text „Predaj skončil". Rozhoduje
  // veľkosť, nie `state`: vypredaná veľkosť skrytého/blokovaného produktu je
  // `discontinued` len kvôli viditeľnosti produktu a zásobu 0 dostať musí.
  it("„Nie je skladom“ skips ended sizes, writes sold-out sizes of a hidden/blocked product; a product with only ended sizes is a no-op to mark", async () => {
    await insertTestVariantForProduct(db, "PU", "PU/S", { pairCode: "1", state: "discontinued", variantVisibility: "0" });
    await insertTestVariantForProduct(db, "PU", "PU/M", { pairCode: "1", state: "out_of_stock" });
    await insertTestVariantForProduct(db, "PU", "PU/L", { pairCode: "1", state: "out_of_stock", availabilityInStockText: "Predaj skončil" });
    await insertTestVariantForProduct(db, "PX", "PX/S", { pairCode: "2", state: "discontinued", availabilityInStockText: "Predaj výrobku skončil" });
    await insertTestVariantForProduct(db, "PH", "PH", { state: "discontinued", productVisibility: "hidden" });
    await insertTestVariantForProduct(db, "PB", "PB/S", { pairCode: "3", state: "discontinued", productVisibility: "blocked" });
    await insertTestVariantForProduct(db, "PB", "PB/M", { pairCode: "3", state: "discontinued", productVisibility: "blocked", variantVisibility: "0" });
    const at = new Date("2026-01-02T00:00:00Z");
    await db.insert(pairingDecisions).values(
      ["PU", "PX", "PH", "PB"].map((productKey) => ({ productKey, status: "unavailable" as const, url: null, decidedBy: userId, decidedAt: at, updatedAt: at })),
    );

    const result = await selectChangedStateDecisions(db, "stock");
    expect([...result.rows].sort((a, b) => a.code.localeCompare(b.code))).toEqual([
      { productKey: "PB", code: "PB/S", pairCode: "3", ...SOLD_OUT },
      { productKey: "PH", code: "PH", pairCode: "", ...SOLD_OUT },
      { productKey: "PU", code: "PU/M", pairCode: "1", ...SOLD_OUT },
    ]);
    expect([...result.productKeys].sort()).toEqual(["PB", "PH", "PU"]);
    expect(result.noopProductKeys).toEqual(["PX"]);
  });

  // Poistka pred prvým importom so stĺpcom export_row: bez poradia niet podkladu
  // na výber jedinej viditeľnej veľkosti — produkt sa preskočí a neoznačí.
  it("„Už sa nebude predávať“ skips (never marks) a product with a live variant not yet imported with export_row; others proceed", async () => {
    await insertTestVariantForProduct(db, "PW", "PW/S", { pairCode: "8", exportRow: 3 });
    await insertTestVariantForProduct(db, "PW", "PW/M", { pairCode: "8", exportRow: null });
    await insertTestVariantForProduct(db, "PK", "PK", {});
    const at = new Date("2026-01-02T00:00:00Z");
    await db.insert(pairingDecisions).values(
      ["PW", "PK"].map((productKey) => ({ productKey, status: "discontinued" as const, url: null, decidedBy: userId, decidedAt: at, updatedAt: at })),
    );

    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.rows.map((r) => r.code)).toEqual(["PK"]);
    expect(result.productKeys).toEqual(["PK"]);
    expect(result.noopProductKeys).toEqual([]);
    expect(result.clearRows.map((r) => [r.field, r.code])).toEqual([["availabilityInStock", "PK"]]);
  });

  // Rozhodnutie majiteľa 5. 12. 2026: všetky veľkosti „Predaj skončil", skryté okrem PRESNE
  // jednej (tej viditeľnej dnes), produkt detailOnly.
  it("„Už sa nebude predávať“: Predaj skončil, only the size visible today stays visible, product detailOnly", async () => {
    const sizes: readonly [string, string, number][] = [
      // veľkosť, variantVisibility dnes, poradie riadku v exporte
      ["XL", "0", 4],
      ["S", "0", 1],
      ["L", "1", 3],
      ["M", "0", 2],
      ["3XL", "0", 5],
    ];
    for (const [size, variantVisibility, exportRow] of sizes) {
      await insertTestVariantForProduct(db, "PD", `PD/${size}`, {
        pairCode: "9",
        sizeLabel: size,
        state: variantVisibility === "0" ? "discontinued" : "out_of_stock",
        variantVisibility,
        exportRow,
      });
    }
    await db.insert(pairingDecisions).values({
      productKey: "PD",
      status: "discontinued",
      url: null,
      decidedBy: userId,
      decidedAt: new Date("2026-01-02T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z"),
    });

    const result = await selectChangedStateDecisions(db, "stock");
    const visible = result.rows.filter((r) => r.variantVisibility === "1").map((r) => r.code);
    expect(visible).toEqual(["PD/L"]);
    expect(result.rows).toHaveLength(5);
    for (const row of result.rows) {
      expect(row).toMatchObject({ productVisibility: "detailOnly", ...SALE_ENDED });
      expect(row.variantVisibility).toBe(row.code === "PD/L" ? "1" : "0");
    }
  });

  it("„Už sa nebude predávať“: several sizes visible today → the first of them in export row order", async () => {
    await insertTestVariantForProduct(db, "PV", "PV/S", { pairCode: "4", sizeLabel: "S", variantVisibility: "0", exportRow: 1 });
    await insertTestVariantForProduct(db, "PV", "PV/M", { pairCode: "4", sizeLabel: "M", variantVisibility: "1", exportRow: 3 });
    await insertTestVariantForProduct(db, "PV", "PV/XL", { pairCode: "4", sizeLabel: "XL", variantVisibility: "", exportRow: 2 });
    await db.insert(pairingDecisions).values({ productKey: "PV", status: "discontinued", url: null, decidedBy: userId, decidedAt: new Date("2026-01-02T00:00:00Z"), updatedAt: new Date("2026-01-02T00:00:00Z") });

    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.rows.filter((r) => r.variantVisibility === "1").map((r) => r.code)).toEqual(["PV/XL"]);
  });

  it("„Už sa nebude predávať“: no size visible today → the first in export row order", async () => {
    await insertTestVariantForProduct(db, "PN", "PN/S", { pairCode: "5", sizeLabel: "S", variantVisibility: "0", exportRow: 22, state: "discontinued" });
    await insertTestVariantForProduct(db, "PN", "PN/M", { pairCode: "5", sizeLabel: "M", variantVisibility: "0", exportRow: 21, state: "discontinued" });
    await insertTestVariantForProduct(db, "PN", "PN/L", { pairCode: "5", sizeLabel: "L", variantVisibility: "0", exportRow: 23, state: "discontinued" });
    await db.insert(pairingDecisions).values({ productKey: "PN", status: "discontinued", url: null, decidedBy: userId, decidedAt: new Date("2026-01-02T00:00:00Z"), updatedAt: new Date("2026-01-02T00:00:00Z") });

    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.rows.filter((r) => r.variantVisibility === "1").map((r) => r.code)).toEqual(["PN/M"]);
  });

  // Tretia fáza: vyprázdniť availabilityInStock LEN tam, kde uložený text nie je prázdny.
  it("„Už sa nebude predávať“: clears availabilityInStock only for live variants with a non-empty stored text (any text)", async () => {
    await insertTestVariantForProduct(db, "PC", "PC/S", { pairCode: "6", availabilityInStockText: "Skladom" });
    await insertTestVariantForProduct(db, "PC", "PC/M", { pairCode: "6", availabilityInStockText: "" });
    await insertTestVariantForProduct(db, "PC", "PC/L", { pairCode: "6", availabilityInStockText: "Predaj skončil" });
    await insertTestVariantForProduct(db, "PC", "PC/XL", { pairCode: "6", availabilityInStockText: "Skladom", missingSince: new Date("2026-01-01T00:00:00Z") });
    await insertTestVariantForProduct(db, "PC", "PC/XXL", { pairCode: "6", availabilityInStockText: "Do 3 dní" });
    await insertTestVariantForProduct(db, "PE", "PE", { availabilityInStockText: "" });
    const at = new Date("2026-01-02T00:00:00Z");
    await db.insert(pairingDecisions).values([
      { productKey: "PC", status: "discontinued", url: null, decidedBy: userId, decidedAt: at, updatedAt: at },
      { productKey: "PE", status: "discontinued", url: null, decidedBy: userId, decidedAt: at, updatedAt: at },
    ]);

    const result = await selectChangedStateDecisions(db, "stock");
    expect([...result.clearRows].sort((a, b) => a.code.localeCompare(b.code))).toEqual([
      { productKey: "PC", code: "PC/L", field: "availabilityInStock" },
      { productKey: "PC", code: "PC/S", field: "availabilityInStock" },
      { productKey: "PC", code: "PC/XXL", field: "availabilityInStock" },
    ]);
    // availabilityOutOfStock prepíše hlavný import („Predaj skončil") — ručný text sa pri ukončení neohlasuje.
    expect(result.customTextCodes).toEqual([]);
    expect([...result.productKeys].sort()).toEqual(["PC", "PE"]);
  });

  // Rozhodnutie majiteľa 7. 12. 2026: výslovný „Skladom" / „Momentálne
  // vypredané" (v ktoromkoľvek poli) sa pri zápise riadka vyprázdni, iný ručný
  // text ostane a ohlási sa.
  it("„Nie je skladom“: clears exact Skladom / Momentálne vypredané in either field, reports (never clears) another manual text", async () => {
    await insertTestVariantForProduct(db, "PQ", "PQ/S", { pairCode: "7", availabilityInStockText: "Skladom", availabilityOutOfStockText: "Momentálne vypredané" });
    await insertTestVariantForProduct(db, "PQ", "PQ/M", { pairCode: "7", availabilityInStockText: "Do 3 dní", availabilityOutOfStockText: "Skladom" });
    await insertTestVariantForProduct(db, "PQ", "PQ/L", { pairCode: "7", availabilityInStockText: "", availabilityOutOfStockText: "" });
    await insertTestVariantForProduct(db, "PQ", "PQ/XL", { pairCode: "7", availabilityInStockText: "Momentálne vypredané", availabilityOutOfStockText: "Na objednávku" });
    // Ukončenú veľkosť „Nie je skladom" nemení vôbec — ani jej texty.
    await insertTestVariantForProduct(db, "PQ", "PQ/3XL", { pairCode: "7", availabilityInStockText: "Predaj skončil", availabilityOutOfStockText: "Momentálne vypredané" });
    const at = new Date("2026-01-02T00:00:00Z");
    await db.insert(pairingDecisions).values({ productKey: "PQ", status: "unavailable", url: null, decidedBy: userId, decidedAt: at, updatedAt: at });

    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.rows.map((r) => r.code)).toEqual(["PQ/L", "PQ/M", "PQ/S", "PQ/XL"]);
    for (const row of result.rows) expect(row).toEqual({ productKey: "PQ", code: row.code, pairCode: "7", ...SOLD_OUT });
    expect(result.clearRows.map((r) => [r.field, r.code])).toEqual([
      ["availabilityOutOfStock", "PQ/M"],
      ["availabilityInStock", "PQ/S"],
      ["availabilityOutOfStock", "PQ/S"],
      ["availabilityInStock", "PQ/XL"],
    ]);
    expect(result.clearRows.every((r) => r.productKey === "PQ")).toBe(true);
    expect(result.customTextCodes).toEqual(["PQ/M", "PQ/XL"]);
  });

  it("„Už sa nebude predávať“ on a hidden product keeps its visibility (no productVisibility column)", async () => {
    await insertTestVariantForProduct(db, "PHD", "PHD/S", { pairCode: "3", sizeLabel: "S", productVisibility: "hidden", state: "discontinued" });
    await insertTestVariantForProduct(db, "PHD", "PHD/M", { pairCode: "3", sizeLabel: "M", productVisibility: "hidden", state: "discontinued" });
    await db.insert(pairingDecisions).values({
      productKey: "PHD",
      status: "discontinued",
      url: null,
      decidedBy: userId,
      decidedAt: new Date("2026-01-02T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z"),
    });

    const result = await selectChangedStateDecisions(db, "stock");
    // obe dnes viditeľné, rovnaké poradie v exporte → prvá podľa kódu (M)
    expect(result.rows).toEqual([
      { productKey: "PHD", code: "PHD/M", pairCode: "3", ...SALE_ENDED, variantVisibility: "1" },
      { productKey: "PHD", code: "PHD/S", pairCode: "3", ...SALE_ENDED, variantVisibility: "0" },
    ]);
  });

  it("emits a discontinued product without variants (empty pairCode) without variantVisibility", async () => {
    await insertTestVariantForProduct(db, "P2", "P2", {});
    await db.insert(pairingDecisions).values({
      productKey: "P2",
      status: "discontinued",
      url: null,
      decidedBy: userId,
      decidedAt: new Date("2026-01-02T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z"),
    });

    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.rows).toEqual([{ productKey: "P2", code: "P2", pairCode: "", ...SALE_ENDED, productVisibility: "detailOnly" }]);
  });

  it("excludes 'good'/'manual' decisions — those go through the existing internalNote path, never a stavová CSV riadok", async () => {
    await insertTestVariantForProduct(db, "P3", "P3", {});
    await db.insert(pairingDecisions).values({
      productKey: "P3",
      status: "good",
      url: "https://dodavatel.example/p3",
      decidedBy: userId,
      decidedAt: new Date("2026-01-02T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z"),
    });

    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.productKeys).toEqual([]);
  });

  it("excludes a decision already state-synced AFTER its last update (nothing changed since)", async () => {
    await insertTestVariantForProduct(db, "P4", "P4", {});
    await db.insert(pairingDecisions).values({
      productKey: "P4",
      status: "unavailable",
      url: null,
      decidedBy: userId,
      decidedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      stateSyncedAt: new Date("2026-01-02T00:00:00Z"),
    });

    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.productKeys).toEqual([]);
  });

  it("includes a decision whose updatedAt moved PAST its last stateSyncedAt (changed again after a sync)", async () => {
    await insertTestVariantForProduct(db, "P5", "P5", {});
    await db.insert(pairingDecisions).values({
      productKey: "P5",
      status: "discontinued",
      url: null,
      decidedBy: userId,
      decidedAt: new Date("2026-01-03T00:00:00Z"),
      updatedAt: new Date("2026-01-03T00:00:00Z"),
      stateSyncedAt: new Date("2026-01-01T00:00:00Z"),
    });

    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.productKeys).toEqual(["P5"]);
  });

  it("skips (never crashes on) a changed decision whose product has zero variants — a data anomaly", async () => {
    // A pairing_decision row requires the referenced product to already
    // exist (FK) — insert one directly with no variant, mirroring
    // `shoptet-writeback-select.integration.test.ts`'s equivalent case.
    const snapshotId = await insertTestSnapshot(db);
    await db.insert(products).values({
      key: "P6-NO-VARIANTS",
      name: "Produkt bez variantu (anomália)",
      supplier: null,
      firstSeenAt: new Date("2026-01-01T00:00:00Z"),
      lastSeenAt: new Date("2026-01-01T00:00:00Z"),
      lastSeenSnapshotId: snapshotId,
    });
    await db.insert(pairingDecisions).values({
      productKey: "P6-NO-VARIANTS",
      status: "unavailable",
      url: null,
      decidedBy: userId,
      decidedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    });

    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.productKeys).toEqual([]);
    expect(result.rows).toEqual([]);
  });

  it("only reports the productKeys of rows actually selected — a synced-and-unchanged sibling stays excluded", async () => {
    await insertTestVariantForProduct(db, "P7", "P7", {});
    await insertTestVariantForProduct(db, "P8", "P8", {});
    await db.insert(pairingDecisions).values([
      {
        productKey: "P7",
        status: "unavailable",
        url: null,
        decidedBy: userId,
        decidedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        stateSyncedAt: new Date("2026-01-02T00:00:00Z"),
      },
      {
        productKey: "P8",
        status: "unavailable",
        url: null,
        decidedBy: userId,
        decidedAt: new Date("2026-01-02T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
    ]);

    const result = await selectChangedStateDecisions(db, "stock");
    expect(result.productKeys).toEqual(["P8"]);

    const all = await db.select().from(pairingDecisions).where(eq(pairingDecisions.productKey, "P7"));
    expect(all).toHaveLength(1);
  });

  it("issue 465: EXCLUDES a variant that went missing from Shoptet (missing_since set) from the state CSV, still emits its LIVE siblings", async () => {
    // Same missing_since poison class as the link write-back (issue 465): a
    // discontinued/unavailable product whose variant Shoptet no longer has must
    // NOT push that dead code into the state CSV (Shoptet rejects the whole
    // batch → run-state-writeback marks nothing → same infinite-retry poison).
    await insertTestVariantForProduct(db, "P465S", "P465S/LIVE", { pairCode: "7" });
    await insertTestVariantForProduct(db, "P465S", "P465S/DEAD", {
      pairCode: "7",
      missingSince: new Date("2026-08-13T09:22:02Z"),
    });
    await db.insert(pairingDecisions).values({
      productKey: "P465S",
      status: "discontinued",
      url: null,
      decidedBy: userId,
      decidedAt: new Date("2026-01-02T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z"),
    });

    const result = await selectChangedStateDecisions(db, "stock");
    // jediný živý variant je zároveň ten viditeľný (výber len zo živých)
    expect(result.rows).toEqual([
      { productKey: "P465S", code: "P465S/LIVE", pairCode: "7", ...SALE_ENDED, productVisibility: "detailOnly", variantVisibility: "1" },
    ]);
    expect(result.rows.map((r) => r.code)).not.toContain("P465S/DEAD");
    // still owns a live variant → marked after a successful import
    expect(result.productKeys).toEqual(["P465S"]);
  });
});
