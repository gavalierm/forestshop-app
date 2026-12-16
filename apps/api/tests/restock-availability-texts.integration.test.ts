import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/db/client.js";
import { products, restockEvents, restockManualOffBaseline, supplierStock, variants } from "../src/db/schema.js";
import type { ShoptetImportConfig } from "../src/modules/shoptet-writeback/config.js";
import { effectiveAvailabilityText } from "../src/modules/catalog/availability.js";
import { selectRestockCandidates } from "../src/modules/restock/queries.js";
import { runRestock, setRestockEnabled } from "../src/modules/restock/run.js";
import { insertTestSnapshot } from "./helpers/catalog.js";
import { withCleanDb } from "./helpers/db.js";

const NOW = new Date("2026-08-04T04:50:00.000Z");
const LINK = "https://huntingshop.eu/bunda";

// Žiadny test nesmie siahnuť na skutočný Shoptet — zápis je vždy vlastná
// implementácia, nikdy `runShoptetImport`.
const CONFIG: ShoptetImportConfig = {
  loginUrl: "https://example.invalid/admin/",
  importUrl: "https://example.invalid/admin/import-produktov/",
  logUrl: "https://example.invalid/admin/import-produktov/log/",
  user: "test",
  password: "test",
};

// Rozhodnutie majiteľa 7. 12. 2026: obchod má predvolené texty dostupnosti v
// globálnom nastavení a výslovný text v poli riadka ho prepisuje. Restock
// zapisuje IBA zásobu 999999; starý výslovný „Skladom" / „Momentálne
// vypredané" vyprázdni až po potvrdenom zapnutí, iný ručný text nemení.
describe("Vypredané → Skladom: texty dostupnosti", () => {
  let db: Database;
  let close: () => Promise<void>;
  let snapshotId: string;

  beforeEach(async () => {
    ({ db, close } = await withCleanDb());
    // Restock berie skladový stĺpec z posledného prijatého exportu (`resolveStateStockColumn`),
    // ten nesmie byť starší než 3 hodiny — jeden sklad = `stock`.
    snapshotId = await insertTestSnapshot(db, { fetchedAt: NOW });
    await setRestockEnabled(db, true, NOW);
    // Východisko ručných vypnutí pri jednom sklade už prebehlo (inak automatika nebeží).
    await db.insert(restockManualOffBaseline).values({ id: "default", doneAt: NOW });
  });
  afterEach(async () => {
    await close();
  });

  const seedSupplierStock = async (): Promise<void> => {
    await db.insert(supplierStock).values({
      link: LINK,
      host: "huntingshop.eu",
      availability: "available",
      availabilityText: "skladom",
      price: "12.50",
      source: "json_ld",
      ok: true,
      error: null,
      httpStatus: 200,
      checkedAt: NOW,
      confirmedAt: new Date(NOW.getTime() - 3_600_000),
    });
  };

  // Vypredaný viditeľný variant s odkazom na dodávateľa (kandidát restocku).
  const seedVariant = async (
    code: string,
    texts: {
      readonly availabilityInStockText: string;
      readonly availabilityOutOfStockText: string;
      readonly availabilityText?: string;
      // issue 526: predobjednávka je predajný variant (zásoba > 0) s textom „Predobjednávka".
      readonly preorder?: boolean;
    },
  ): Promise<void> => {
    const productKey = `prod-${code}`;
    await db.insert(products).values({
      key: productKey,
      name: `Produkt ${code}`,
      supplier: "Dodávateľ",
      internalNote: LINK,
      firstSeenAt: NOW,
      lastSeenAt: NOW,
      lastSeenSnapshotId: snapshotId,
    });
    await db.insert(variants).values({
      code,
      productKey,
      guid: productKey,
      name: `Produkt ${code}`,
      stock: texts.preorder === true ? 5 : 0,
      availabilityInStockText: texts.availabilityInStockText,
      availabilityOutOfStockText: texts.availabilityOutOfStockText,
      availabilityText: texts.availabilityText ?? (texts.availabilityOutOfStockText === "" ? "Momentálne vypredané" : texts.availabilityOutOfStockText),
      productVisibility: "visible",
      state: texts.preorder === true ? "sellable" : "out_of_stock",
      firstSeenAt: NOW,
      lastSeenAt: NOW,
      lastSeenSnapshotId: snapshotId,
    });
  };

  // Rozhodnutie majiteľa 7. 12. 2026: vyprázdňuje sa výslovný „Skladom" /
  // „Momentálne vypredané" v ktoromkoľvek poli, každé pole samostatným importom
  // (code + jeden stĺpec, applyEmptyValues 1), až po potvrdenom hlavnom importe
  // a zázname prepnutia. Iný ručný text ostane a ohlási sa.
  it("vyprázdni starý tvar oboch polí dvomi importmi až po zázname prepnutia, ručný text ohlási a nezmení", async () => {
    await seedSupplierStock();
    await seedVariant("R1", { availabilityInStockText: "Skladom", availabilityOutOfStockText: "Momentálne vypredané" });
    await seedVariant("R2", { availabilityInStockText: "", availabilityOutOfStockText: "Momentálne vypredané" });
    await seedVariant("R3", { availabilityInStockText: "Do 3 dní", availabilityOutOfStockText: "Skladom" });
    await seedVariant("R4", { availabilityInStockText: "", availabilityOutOfStockText: "" });
    const uploads: { readonly csv: string; readonly applyEmptyValues: boolean | undefined; readonly eventsBefore: number }[] = [];
    const capturingImport = vi.fn(async (input: { readonly csv: Buffer; readonly applyEmptyValues?: boolean }) => {
      const eventsBefore = (await db.select().from(restockEvents)).length;
      uploads.push({ csv: input.csv.toString("utf8").replace(/^\uFEFF/, ""), applyEmptyValues: input.applyEmptyValues, eventsBefore });
      return { ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" };
    });

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: capturingImport });

    expect(uploads).toEqual([
      { csv: "code;pairCode;stock\r\nR1;;999999\r\nR2;;999999\r\nR3;;999999\r\nR4;;999999\r\n", applyEmptyValues: false, eventsBefore: 0 },
      // vyprázdnenie ide až po zázname prepnutia (4 restock_event)
      { csv: "code;availabilityInStock\r\nR1;\r\n", applyEmptyValues: true, eventsBefore: 4 },
      { csv: "code;availabilityOutOfStock\r\nR1;\r\nR2;\r\nR3;\r\n", applyEmptyValues: true, eventsBefore: 4 },
    ]);
    expect(result).toMatchObject({ status: "ok", switched: 4, customAvailabilityTextCodes: ["R3"], warnings: [] });
  });

  // Text neblokuje predaj: kandidát s iným ručným textom sa zapne (zásoba
  // 999999), text ostane bez zmeny a ohlási sa; vyprázdňovací import sa
  // nepošle, keď niet čo vyprázdniť.
  it("kandidáta s ručným textom zapne, text nezmení a ohlási", async () => {
    await seedSupplierStock();
    await seedVariant("T1", { availabilityInStockText: "", availabilityOutOfStockText: "Do 3 dní", availabilityText: "Do 3 dní" });
    const uploads: string[] = [];
    const capturingImport = vi.fn((input: { readonly csv: Buffer }) => {
      uploads.push(input.csv.toString("utf8").replace(/^\uFEFF/, ""));
      return Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" });
    });

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: capturingImport });

    expect(result).toEqual({ status: "ok", switched: 1, overLimit: 0, codes: ["T1"], switchedOff: 0, offCodes: [], offOverLimit: 0, customAvailabilityTextCodes: ["T1"], warnings: [] });
    expect(uploads).toEqual(["code;pairCode;stock\r\nT1;;999999\r\n"]);
    expect(await db.select().from(restockEvents)).toHaveLength(1);
  });

  // Predaj je dôležitejší než text (prázdne pole aj starý výslovný text
  // ukazujú zákazníkovi to isté): zlyhané vyprázdnenie (mäkké aj výnimka)
  // nezruší úspech zapnutia — záznam prepnutia aj zásoba ostanú, beh skončí
  // ako „ok" s varovaním.
  it("zlyhané vyprázdnenie (mäkké aj výnimka) nezruší zapnutie, uvedie sa ako varovanie", async () => {
    await seedSupplierStock();
    await seedVariant("U1", { availabilityInStockText: "Skladom", availabilityOutOfStockText: "Momentálne vypredané" });
    const calls: (boolean | undefined)[] = [];
    const flakyImport = vi.fn((input: { readonly applyEmptyValues?: boolean }) => {
      calls.push(input.applyEmptyValues);
      if (calls.length === 2) {
        return Promise.resolve({ ok: false as const, processed: 1, updated: 0, failed: 1, errorDetail: "riadok 1: chyba", rawResultText: "" });
      }
      if (calls.length === 3) return Promise.reject(new Error("Shoptet blokuje IP"));
      return Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" });
    });

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: flakyImport });

    expect(calls).toEqual([false, true, true]);
    expect(result).toMatchObject({ status: "ok", switched: 1, codes: ["U1"] });
    if (result.status !== "ok") throw new Error("čakal som ok");
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toMatch(/availabilityInStock.*riadok 1: chyba/);
    expect(result.warnings[1]).toMatch(/availabilityOutOfStock.*Shoptet blokuje IP/);
    expect(await db.select().from(restockEvents)).toHaveLength(1);
    const [row] = await db.select({ stock: variants.stock }).from(variants).where(eq(variants.code, "U1"));
    expect(row?.stock).toBe(999999);
  });
  // Rozhodnutie koordinátora k issue 526 (nadväzuje na rozhodnutie majiteľa
  // 7. 12. 2026): predobjednávková vetva má prepnúť variant na „predáva sa" =
  // zásoba 999999 a prázdne polia. Pole s predobjednávkovým textom (v
  // ktoromkoľvek z dvoch polí) sa preto vyprázdni tým istým vyprázdňovacím
  // importom ako starý Skladom / Momentálne vypredané; iný ručný text ostane a ohlási sa.
  const okUpload = { ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" };

  it("predobjednávkový kandidát: zásoba + vyprázdnenie poľa s predobjednávkou (aj v availabilityOutOfStock), iný ručný text ostane", async () => {
    await seedSupplierStock();
    await seedVariant("Q1", { preorder: true, availabilityInStockText: "Predobjednávka – do 2 týždňov", availabilityOutOfStockText: "Do 3 dní", availabilityText: "Predobjednávka – do 2 týždňov" });
    await seedVariant("Q2", { preorder: true, availabilityInStockText: "Předobjednávka", availabilityOutOfStockText: "Predobjednávka", availabilityText: "Předobjednávka" });
    const uploads: { readonly csv: string; readonly applyEmptyValues: boolean | undefined }[] = [];
    const capturingImport = vi.fn((input: { readonly csv: Buffer; readonly applyEmptyValues?: boolean }) => {
      uploads.push({ csv: input.csv.toString("utf8").replace(/^\uFEFF/, ""), applyEmptyValues: input.applyEmptyValues });
      return Promise.resolve(okUpload);
    });

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: capturingImport });

    expect(uploads).toEqual([
      { csv: "code;pairCode;stock\r\nQ1;;999999\r\nQ2;;999999\r\n", applyEmptyValues: false },
      { csv: "code;availabilityInStock\r\nQ1;\r\nQ2;\r\n", applyEmptyValues: true },
      // „Do 3 dní" (Q1) je iný ručný text — nevyprázdni sa
      { csv: "code;availabilityOutOfStock\r\nQ2;\r\n", applyEmptyValues: true },
    ]);
    expect(result).toEqual({ status: "ok", switched: 2, overLimit: 0, codes: ["Q1", "Q2"], switchedOff: 0, offCodes: [], offOverLimit: 0, customAvailabilityTextCodes: ["Q1"], warnings: [] });
  });

  // Idempotencia predobjednávky: po úspešnom vyprázdnení ďalší katalógový
  // import prečíta prázdne pole → efektívny text je predvolený „Skladom" →
  // variant už nie je kandidátom. Pri zlyhanom vyprázdnení ostane kandidátom a
  // ďalší beh to skúsi znova (varovanie vo výsledku).
  // Katalógový import po behu: pole v Shoptete je prázdne IBA vtedy, keď ho
  // vyprázdňovací import (code;availabilityInStock s applyEmptyValues 1) naozaj
  // poslal a import prešiel; inak ostáva pôvodný text.
  const clearedInStock = (uploads: readonly { readonly csv: string; readonly applyEmptyValues: boolean | undefined; readonly ok: boolean }[], code: string): boolean =>
    uploads.some((u) => u.ok && u.applyEmptyValues === true && u.csv.startsWith("code;availabilityInStock\r\n") && u.csv.includes(`\r\n${code};\r\n`));
  const importCatalogAfterWrite = async (code: string, availabilityInStockText: string): Promise<void> => {
    const stock = 999999;
    await db
      .update(variants)
      .set({ stock, availabilityInStockText, availabilityText: effectiveAvailabilityText({ stock, inStockText: availabilityInStockText, outOfStockText: "" }), state: "sellable" })
      .where(eq(variants.code, code));
  };

  it("po úspešnom vyprázdnení predobjednávky ju ďalší beh (po importe katalógu) nevyberie", async () => {
    await seedSupplierStock();
    await seedVariant("Q3", { preorder: true, availabilityInStockText: "Predobjednávka", availabilityOutOfStockText: "", availabilityText: "Predobjednávka" });

    const uploads: { readonly csv: string; readonly applyEmptyValues: boolean | undefined; readonly ok: boolean }[] = [];
    const capturingImport = vi.fn((input: { readonly csv: Buffer; readonly applyEmptyValues?: boolean }) => {
      uploads.push({ csv: input.csv.toString("utf8").replace(/^\uFEFF/, ""), applyEmptyValues: input.applyEmptyValues, ok: true });
      return Promise.resolve(okUpload);
    });

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: capturingImport });
    expect(result).toMatchObject({ status: "ok", codes: ["Q3"], warnings: [] });
    await importCatalogAfterWrite("Q3", clearedInStock(uploads, "Q3") ? "" : "Predobjednávka");

    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toEqual([]);
  });

  it("pri zlyhanom vyprázdnení predobjednávky je varovanie a variant ostane kandidátom na ďalší beh", async () => {
    await seedSupplierStock();
    await seedVariant("Q4", { preorder: true, availabilityInStockText: "Predobjednávka", availabilityOutOfStockText: "", availabilityText: "Predobjednávka" });
    const failingClear = vi.fn((input: { readonly applyEmptyValues?: boolean }) =>
      Promise.resolve(input.applyEmptyValues === true ? { ok: false as const, processed: 1, updated: 0, failed: 1, errorDetail: "riadok 1: chyba", rawResultText: "" } : okUpload),
    );

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: failingClear });
    expect(failingClear).toHaveBeenCalledTimes(2);
    if (result.status !== "ok") throw new Error("čakal som ok");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/availabilityInStock.*Q4.*riadok 1: chyba/);
    // text v Shoptete ostal → import katalógu ho prečíta znova
    await importCatalogAfterWrite("Q4", "Predobjednávka");

    expect((await selectRestockCandidates(db, NOW, "stock")).picked.map((c) => [c.variantCode, c.reason])).toEqual([["Q4", "preorder"]]);
  });
});
