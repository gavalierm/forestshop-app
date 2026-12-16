import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/db/client.js";
import { products, restockEvents, restockManualOffBaseline, shopProductUrl, supplierStock, variants } from "../src/db/schema.js";
import type { ShoptetImportConfig } from "../src/modules/shoptet-writeback/config.js";
import { runRestock, setRestockEnabled } from "../src/modules/restock/run.js";
import { saveSupplierWarehouseName } from "../src/modules/shoptet-writeback/supplier-warehouse.js";
import { listRestockEvents, listRestockWaiting, selectRestockCandidates } from "../src/modules/restock/queries.js";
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

describe("prepínanie Vypredané → Skladom", () => {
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

  const seedSupplierStock = async (over: Partial<typeof supplierStock.$inferInsert> = {}): Promise<void> => {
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
      ...over,
    });
  };

  const seedVariant = async (
    code: string,
    over: {
      readonly state?: "sellable" | "out_of_stock" | "discontinued";
      readonly productVisibility?: string;
      readonly internalNote?: string | null;
      readonly missingSince?: Date | null;
      // issue 224: viac variantov (veľkostí) toho istého produktu, keď
      // zdieľajú tú istú linku, potrebuje SPOLOČNÝ productKey — inak by
      // každý `code` dostal vlastný produkt s vlastným `internalNote`.
      readonly productKey?: string;
      readonly sizeLabel?: string | null;
      // issue 526: predobjednávka sa odlíši textom dostupnosti, nie stavom —
      // predvolený „Vypredané" ostáva pre existujúce testy.
      readonly availabilityText?: string;
      // Rozhodnutie majiteľa 3. 12. 2026 o ručnom vypnutí: ručne vypnutá veľkosť (`restock/manual-off.ts`).
      readonly manualOffAt?: Date | null;
      // Zmiešaný starý ukončený tvar (text „Predaj skončil" v jednom z polí).
      readonly availabilityInStockText?: string;
      readonly availabilityOutOfStockText?: string;
    } = {},
  ): Promise<void> => {
    const productKey = over.productKey ?? `prod-${code}`;
    await db
      .insert(products)
      .values({
        key: productKey,
        name: `Produkt ${code}`,
        supplier: "Dodávateľ",
        internalNote: over.internalNote === undefined ? LINK : over.internalNote,
        firstSeenAt: NOW,
        lastSeenAt: NOW,
        lastSeenSnapshotId: snapshotId,
      })
      .onConflictDoNothing();
    await db.insert(variants).values({
      code,
      productKey,
      guid: productKey,
      sizeLabel: over.sizeLabel ?? null,
      name: `Produkt ${code}`,
      stock: 0,
      availabilityInStockText: over.availabilityInStockText ?? "Skladom",
      availabilityOutOfStockText: over.availabilityOutOfStockText ?? over.availabilityText ?? "Vypredané",
      availabilityText: over.availabilityText ?? "Vypredané",
      productVisibility: over.productVisibility ?? "visible",
      state: over.state ?? "out_of_stock",
      missingSince: over.missingSince ?? null,
      manualOffAt: over.manualOffAt ?? null,
      firstSeenAt: NOW,
      lastSeenAt: NOW,
      lastSeenSnapshotId: snapshotId,
    });
  };

  const okImport = vi.fn(() =>
    Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" }),
  );

  it("prepne vypredaný viditeľný produkt, ktorý dodávateľ potvrdene má", async () => {
    await seedSupplierStock();
    await seedVariant("A1");

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: okImport });

    expect(result).toMatchObject({ status: "ok", switched: 1, codes: ["A1"] });
    const [event] = await db.select().from(restockEvents).where(eq(restockEvents.variantCode, "A1"));
    expect(event?.supplierLink).toBe(LINK);
    expect(event?.supplierAvailabilityText).toBe("skladom");
  });

  // issue 224: jedna linka môže niesť VIAC riadkov naraz (jeden na každú
  // veľkosť) — variant sa smie prepnúť LEN keď je dostupný RIADOK jeho
  // VLASTNEJ veľkosti, nikdy podľa dostupnosti inej veľkosti tej istej linky.
  it("z linky s viacerými veľkosťami sa prepne LEN variant svojej vlastnej dostupnej veľkosti", async () => {
    await seedSupplierStock({ sizeLabel: "L-X", availability: "available" });
    await seedSupplierStock({ sizeLabel: "S-M", availability: "unavailable" });
    await seedVariant("16707/L-X", { productKey: "prod-16707", sizeLabel: "L-X" });
    await seedVariant("16707/S-M", { productKey: "prod-16707", sizeLabel: "S-M" });

    const { picked } = await selectRestockCandidates(db, NOW, "stock");

    expect(picked.map((c) => c.variantCode)).toEqual(["16707/L-X"]);
  });

  // TOTO je hlavná bezpečnostná podmienka celej úlohy: `detailOnly` je vedomé
  // rozhodnutie majiteľa produkt nepredávať a má ROVNAKÝ stav `out_of_stock`
  // ako bežné vypredané (na reálnom exporte 526 riadkov).
  it("NIKDY neprepne detailOnly ani inú skrytú viditeľnosť", async () => {
    await seedSupplierStock();
    for (const [code, visibility] of [
      ["B1", "detailOnly"],
      ["B2", "hidden"],
      ["B3", "blocked"],
      ["B4", "cashDeskOnly"],
      ["B5", "blockUnregistered"],
    ] as const) {
      await seedVariant(code, { productVisibility: visibility });
    }

    const { picked } = await selectRestockCandidates(db, NOW, "stock");

    expect(picked).toHaveLength(0);
  });

  it("neprepne produkt, ktorý už je predajný (idempotencia)", async () => {
    await seedSupplierStock();
    await seedVariant("C1", { state: "sellable" });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toHaveLength(0);
  });

  it("neprepne produkt s ukončeným predajom", async () => {
    await seedSupplierStock();
    await seedVariant("D1", { state: "discontinued" });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toHaveLength(0);
  });

  // issue 526 — jadro úlohy: predobjednávka (stav `sellable`, text
  // „Predobjednávka"), ktorú dodávateľ potvrdene má, sa prepne na „Skladom".
  it("prepne aj produkt v stave Predobjednávka, ktorý dodávateľ potvrdene má", async () => {
    await seedSupplierStock();
    await seedVariant("P1", { state: "sellable", availabilityText: "Predobjednávka" });

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: okImport });

    expect(result).toMatchObject({ status: "ok", switched: 1, codes: ["P1"] });
  });

  // Kontrola rozsahu: bežný predajný produkt (bez predobjednávky) sa NESMIE
  // stať kandidátom len preto, že je `sellable` — inak by sa zapínalo naprázdno
  // všetko, čo je v predaji.
  it("neprepne bežný predajný produkt bez predobjednávky", async () => {
    await seedSupplierStock();
    await seedVariant("P2", { state: "sellable", availabilityText: "Skladom" });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toHaveLength(0);
  });

  // Jednotlivo vypnutá predobjednávková veľkosť je `discontinued` (vypnutie sa
  // v `availability.ts` kontroluje PRED textom) — kotva `state='sellable'` ju
  // musí vylúčiť, rovnako ako vypnutú vypredanú.
  it("neprepne jednotlivo vypnutý predobjednávkový variant (discontinued)", async () => {
    await seedSupplierStock();
    await seedVariant("P3", { state: "discontinued", availabilityText: "Predobjednávka" });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toHaveLength(0);
  });

  // `detailOnly` predobjednávka je `sellable`, ale majiteľ ju vedome nepredáva
  // v katalógu — `product_visibility` filter ju musí vylúčiť rovnako ako
  // vypredanú `detailOnly`.
  it("neprepne detailOnly predobjednávku", async () => {
    await seedSupplierStock();
    await seedVariant("P4", {
      state: "sellable",
      availabilityText: "Predobjednávka",
      productVisibility: "detailOnly",
    });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toHaveLength(0);
  });

  // issue 526 review: feed-guard (issue 226) sa NEAPLIKUJE na predobjednávku —
  // sme `sellable`, takže feed „in stock" je ZHODA, nie rozpor. Predobjednávka
  // s feedom „in stock" sa preto prepne (inak by feedom-„in stock" predobjednávky
  // ticho vypadli a úloha by pre ne nič neurobila). Kontrast: vypredaná s
  // feedom „in stock" sa NAOPAK podrží — to drží existujúci test „Z1".
  it("prepne predobjednávku aj keď feed hovorí 'in stock' (na rozdiel od vypredanej)", async () => {
    await seedSupplierStock();
    await seedVariant("P5", { state: "sellable", availabilityText: "Predobjednávka" });
    await db.insert(shopProductUrl).values({
      code: "P5",
      url: "https://www.forestshop.sk/p5/",
      availability: "in stock",
      fetchedAt: NOW,
    });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked.map((c) => c.variantCode)).toEqual(["P5"]);
  });

  // Overovací zoznam musí ukázať PRESNE to, čo beh prepne — vrátane
  // predobjednávkových kandidátov (listing = beh, spoločná `allRestockCandidates`).
  it("overovací zoznam ukáže aj predobjednávkového kandidáta", async () => {
    await seedSupplierStock();
    await seedVariant("P6", { state: "sellable", availabilityText: "Predobjednávka" });

    const zoznam = await listRestockWaiting(db, NOW, { limit: 50, offset: 0 }, "stock");
    expect(zoznam.rows.map((r) => r.variantCode)).toEqual(["P6"]);
  });

  // issue 527: overovací zoznam musí niesť `reason`, aby ho UI vedelo
  // rozlíšiť badge-om — vypredaný `state` aj predobjednávkový `state`+text
  // v JEDNOM behu, jednoznačne priamo z `variants.state`.
  it("overovací zoznam rozlíši dôvod kandidáta (vypredané vs predobjednávka)", async () => {
    await seedSupplierStock();
    await seedVariant("P9", { state: "out_of_stock" });
    await seedSupplierStock({ link: "https://huntingshop.eu/bunda2" });
    await seedVariant("P10", {
      state: "sellable",
      availabilityText: "Predobjednávka",
      internalNote: "https://huntingshop.eu/bunda2",
      productKey: "prod-P10",
    });

    const zoznam = await listRestockWaiting(db, NOW, { limit: 50, offset: 0 }, "stock");
    const byCode = new Map(zoznam.rows.map((r) => [r.variantCode, r.reason]));
    expect(byCode.get("P9")).toBe("out_of_stock");
    expect(byCode.get("P10")).toBe("preorder");
  });

  // issue 526 review: match je SUBSTRING (`LIKE '%predobjedn%'`), rovnako ako
  // `OUT_OF_STOCK_MARKERS`'s `.includes()` — text s markerom UPROSTRED sa tiež
  // chytí. Pinuje substring sémantiku (mutácia na prefix-match by inak prešla).
  it("prepne aj predobjednávkový text s markerom uprostred (substring, nie presná zhoda)", async () => {
    await seedSupplierStock();
    await seedVariant("P7", { state: "sellable", availabilityText: "Tovar na predobjednávku" });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked.map((c) => c.variantCode)).toEqual(["P7"]);
  });

  // issue 526 review: český tvar „Předobjednávka" (ř ≠ r) má vlastný marker
  // („předobjedn") — bez neho by ho `LIKE '%predobjedn%'` nechytil.
  it("prepne aj český tvar Předobjednávka", async () => {
    await seedSupplierStock();
    await seedVariant("P8", { state: "sellable", availabilityText: "Předobjednávka" });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked.map((c) => c.variantCode)).toEqual(["P8"]);
  });

  // Obchod riadený zásobou (3. 12. 2026): kanonický riadok „predáva sa" a nič
  // iné — žiadne productVisibility (automatika vyberá len `visible`).
  // Rozhodnutie majiteľa 7. 12. 2026: hlavný import nesie IBA zásobu, texty dá
  // obchod z globálneho nastavenia; starý výslovný „Skladom" vyprázdni
  // samostatný import s applyEmptyValues 1 až PO hlavnom.
  it("zapíše IBA zásobu 999999 (žiadne texty), starý výslovný Skladom vyprázdni samostatným importom", async () => {
    await seedSupplierStock();
    await seedVariant("A9", { availabilityOutOfStockText: "" });
    const uploads: { readonly csv: string; readonly applyEmptyValues: boolean | undefined }[] = [];
    const capturingImport = vi.fn((input: { readonly csv: Buffer; readonly applyEmptyValues?: boolean }) => {
      uploads.push({ csv: input.csv.toString("utf8").replace(/^\uFEFF/, ""), applyEmptyValues: input.applyEmptyValues });
      return Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" });
    });

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: capturingImport });

    expect(uploads).toEqual([
      { csv: "code;pairCode;stock\r\nA9;;999999\r\n", applyEmptyValues: false },
      { csv: "code;availabilityInStock\r\nA9;\r\n", applyEmptyValues: true },
    ]);
    expect(result).toEqual({ status: "ok", switched: 1, overLimit: 0, codes: ["A9"], switchedOff: 0, offCodes: [], offOverLimit: 0, customAvailabilityTextCodes: [], warnings: [] });
    // Zásoba aj v našej DB (stav ostáva na importe) — ďalší import tak zachytí
    // pokles, ak niekto veľkosť hneď ručne vypne.
    const [row] = await db.select({ stock: variants.stock, state: variants.state }).from(variants).where(eq(variants.code, "A9"));
    expect(row).toEqual({ stock: 999999, state: "out_of_stock" });
  });

  // Dva sklady: starý `stock` by Shoptet zapísal do PREDVOLENÉHO skladu =
  // predajne. Restock berie stĺpec rovnako ako stavový zápis
  // (`resolveStateStockColumn`): nastavený sklad → `stock:<sklad dodávateľov>`,
  // nenastavený → nenahrá nič a vráti dôvod.
  describe("e-shop s dvoma skladmi", () => {
    const LATER = new Date(NOW.getTime() + 60_000);
    const uploads: string[] = [];
    const importFn = vi.fn((input: { readonly csv: Buffer }) => {
      uploads.push(input.csv.toString("utf8").replace(/^\uFEFF/, ""));
      return Promise.resolve({ ok: true as const, processed: 1, updated: 1, failed: 0, errorDetail: null, rawResultText: "OK" });
    });
    beforeEach(async () => {
      uploads.length = 0;
      await seedSupplierStock();
      await seedVariant("W1", { availabilityInStockText: "", availabilityOutOfStockText: "" });
      // Posledný prijatý export už má dva sklady.
      await insertTestSnapshot(db, { fetchedAt: LATER, columns: ["code", "stock:Predajňa", "stock:Dodávatelia"], stockWarehouses: ["Predajňa", "Dodávatelia"] });
      // Východisko ručných vypnutí pri viacerých skladoch už prebehlo (inak automatika nebeží).
      await db.insert(restockManualOffBaseline).values({ id: "warehouse", doneAt: LATER });
    });

    // Rozhodnutie majiteľa 16. 12. 2026: sklad dodávateľov je vypínač, „predáva sa" = 1000.
    it("zapíše zásobu do stock:<sklad dodávateľov>, nikdy do stock: 1000", async () => {
      expect(await saveSupplierWarehouseName(db, "Dodávatelia", LATER)).toEqual({ ok: true, name: "Dodávatelia" });
      const result = await runRestock({ db, now: LATER, config: CONFIG, importToShoptet: importFn });
      expect(result).toMatchObject({ status: "ok", switched: 1, codes: ["W1"] });
      expect(uploads).toEqual(["code;pairCode;stock:Dodávatelia\r\nW1;;1000\r\n"]);
    });

    it("bez nastaveného skladu dodávateľov nenahrá nič a vráti dôvod", async () => {
      const result = await runRestock({ db, now: LATER, config: CONFIG, importToShoptet: importFn });
      expect(result.status === "stopped" ? result.reason : result.status).toMatch(/viac skladov/);
      expect(uploads).toEqual([]);
      expect(await db.select().from(restockEvents)).toEqual([]);
    });
  });

  // Rozhodnutie majiteľa 3. 12. 2026 o ručnom vypnutí: veľkosť, ktorú vypol niekto iný než dodávateľ, sa
  // nezapne — ani v behu, ani v overovacom zozname (spoločná allRestockCandidates).
  it("nezapne ručne vypnutú veľkosť ani ju neukáže v overovacom zozname", async () => {
    await seedSupplierStock();
    await seedVariant("M1", { manualOffAt: new Date(NOW.getTime() - 7_200_000) });
    await seedVariant("M2");

    expect((await selectRestockCandidates(db, NOW, "stock")).picked.map((c) => c.variantCode)).toEqual(["M2"]);
    expect((await listRestockWaiting(db, NOW, { limit: 50, offset: 0 }, "stock")).rows.map((r) => r.variantCode)).toEqual(["M2"]);
  });

  // Zmiešaný starý ukončený tvar: stav `out_of_stock` (pri zásobe 0 sa ukáže
  // druhé pole), ale KTORÝKOĽVEK uložený text „skon" znamená ukončený predaj —
  // restock ho nesmie vrátiť do predaja (aj predobjednávkovú vetvu).
  it("nezapne variant, ktorého ktorýkoľvek uložený text dostupnosti hovorí „Predaj skončil“", async () => {
    await seedSupplierStock();
    await seedVariant("K1", { availabilityInStockText: "Predaj skončil", availabilityOutOfStockText: "Momentálne vypredané", availabilityText: "Momentálne vypredané" });
    await seedVariant("K2", { availabilityOutOfStockText: "Predaj výrobku skončil", availabilityText: "Momentálne vypredané" });
    await seedVariant("K3", { state: "sellable", availabilityText: "Predobjednávka", availabilityInStockText: "Predaj skončil" });
    await seedVariant("K4", { availabilityText: "Momentálne vypredané" });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked.map((c) => c.variantCode)).toEqual(["K4"]);
  });

  it("neprepne variant, ktorý zmizol z exportu", async () => {
    await seedSupplierStock();
    await seedVariant("E1", { missingSince: NOW });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toHaveLength(0);
  });

  it("neprepne na základe nečitateľnej stránky ani zlyhanej kontroly", async () => {
    await seedSupplierStock({ availability: "unknown", confirmedAt: null });
    await seedVariant("F1");
    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toHaveLength(0);

    await db.update(supplierStock).set({ ok: false, availability: "available" }).where(eq(supplierStock.link, LINK));
    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toHaveLength(0);
  });

  it("neprepne na základe zastaraného potvrdenia", async () => {
    await seedSupplierStock({ confirmedAt: new Date(NOW.getTime() - 49 * 3_600_000) });
    await seedVariant("G1");

    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toHaveLength(0);
  });

  it("neprepne produkt bez dodávateľskej linky", async () => {
    await seedSupplierStock();
    await seedVariant("H1", { internalNote: "Soxland (bez odkazu)" });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toHaveLength(0);
  });

  // Rozhodnutie majiteľa: najviac 50 za beh, zvyšok počká a appka to napíše.
  it("drží strop prepnutí za jeden beh a povie, koľko ich čaká", async () => {
    await seedSupplierStock();
    for (let i = 0; i < 5; i += 1) await seedVariant(`I${String(i)}`);

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: okImport, limit: 2 });

    expect(result).toMatchObject({ status: "ok", switched: 2, overLimit: 3 });
    expect(await db.select().from(restockEvents)).toHaveLength(2);
  });

  // Import do Shoptetu je všetko-alebo-nič — tvrdiť, že sa niečo preplo,
  // by po zlyhaní bola lož.
  it("po zlyhaní zápisu do Shoptetu nezapíše ŽIADNE prepnutie", async () => {
    await seedSupplierStock();
    await seedVariant("J1");
    const zlyhanie = vi.fn(() =>
      Promise.resolve({
        ok: false as const,
        processed: 0,
        updated: 0,
        failed: 1,
        errorDetail: "prihlásenie zlyhalo",
        rawResultText: "",
      }),
    );

    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: zlyhanie });

    expect(result).toMatchObject({ status: "failed", attempted: 1 });
    expect(await db.select().from(restockEvents)).toHaveLength(0);
    const [row] = await db.select({ stock: variants.stock }).from(variants).where(eq(variants.code, "J1"));
    expect(row?.stock).toBe(0);
  });

  // issue 217 — overovací zoznam pre majiteľa. Kľúčová vlastnosť: musí ukazovať
  // PRESNE to, čo automatizácia prepne, len bez stropu a po stránkach.
  it("overovací zoznam ukáže aj kandidátov nad stropom a spočíta dodávateľov", async () => {
    await seedSupplierStock();
    for (let i = 0; i < 5; i += 1) await seedVariant(`W${String(i)}`);

    const prva = await listRestockWaiting(db, NOW, { limit: 2, offset: 0 }, "stock");
    expect(prva.total).toBe(5);
    expect(prva.rows).toHaveLength(2);
    expect(prva.suppliers).toEqual([{ name: "Dodávateľ", count: 5 }]);

    const druha = await listRestockWaiting(db, NOW, { limit: 2, offset: 2 }, "stock");
    expect(druha.rows.map((r) => r.variantCode)).not.toEqual(prva.rows.map((r) => r.variantCode));
  });

  // issue 220 — majiteľ o pôvodných odkazoch: „tie linky na nase produkty su
  // uplne hrozne". Adresa detailu prichádza z feedu pre porovnávače; kód, ktorý
  // vo feede nie je, NESMIE zo zoznamu vypadnúť (inak by sa prepol produkt,
  // ktorý majiteľ nikdy nevidel — trieda chyby z issue 219).
  it("overovací zoznam nesie priamu adresu z feedu a bez nej riadok nezahodí", async () => {
    await seedSupplierStock();
    await seedVariant("U1");
    await seedVariant("U2");
    await db.insert(shopProductUrl).values({
      code: "U1",
      url: "https://www.forestshop.sk/bunda/?variantId=4211",
      fetchedAt: NOW,
    });

    const zoznam = await listRestockWaiting(db, NOW, { limit: 50, offset: 0 }, "stock");
    expect(zoznam.total).toBe(2);
    expect(
      Object.fromEntries(zoznam.rows.map((r) => [r.variantCode, r.ourUrl])),
    ).toEqual({
      U1: "https://www.forestshop.sk/bunda/?variantId=4211",
      U2: null,
    });
  });

  it("overovací zoznam filtruje podľa dodávateľa", async () => {
    await seedSupplierStock();
    await seedVariant("X1");
    await db.update(products).set({ supplier: "Iný" }).where(eq(products.key, "prod-X1"));
    await seedVariant("X2");

    expect((await listRestockWaiting(db, NOW, { limit: 50, offset: 0, supplier: "Iný" }, "stock")).total).toBe(1);
    expect((await listRestockWaiting(db, NOW, { limit: 50, offset: 0, supplier: "Dodávateľ" }, "stock")).total).toBe(1);
  });

  // Zoznam, podľa ktorého sa majiteľ rozhoduje, sa nesmie rozísť s výberom
  // nočného behu — inak by overil jedno a prepli by sa iné produkty.
  it("overovací zoznam vylučuje detailOnly rovnako ako samotné prepínanie", async () => {
    await seedSupplierStock();
    await seedVariant("Y1", { productVisibility: "detailOnly" });

    expect((await listRestockWaiting(db, NOW, { limit: 50, offset: 0 }, "stock")).total).toBe(0);
  });

  it("bez kandidátov do Shoptetu vôbec nesiahne", async () => {
    const import_ = vi.fn();
    const result = await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: import_ });

    expect(result).toMatchObject({ status: "nothing_to_do" });
    expect(import_).not.toHaveBeenCalled();
  });

  // issue 226: keď Shoptetov VLASTNÝ feed hovorí "skladom" pre variant, ktorý
  // MY vedieme ako vypredané, naše odvodenie je podozrivé — kandidátom sa
  // nesmie stať, kým sa rozpor nevysvetlí (rovnaký princíp ako "unknown"
  // v issue 213 — radšej sa nedotknúť, než hádať).
  it("nevyberie kandidáta, ktorého náš vypredaný stav odporuje feedu 'skladom'", async () => {
    await seedSupplierStock();
    await seedVariant("Z1");
    await db.insert(shopProductUrl).values({
      code: "Z1",
      url: "https://www.forestshop.sk/z1/",
      availability: "in stock",
      fetchedAt: NOW,
    });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked).toHaveLength(0);
  });

  it("VYBERIE kandidáta, ktorého feed potvrdzuje 'vypredané' (zhoda, nie rozpor)", async () => {
    await seedSupplierStock();
    await seedVariant("Z2");
    await db.insert(shopProductUrl).values({
      code: "Z2",
      url: "https://www.forestshop.sk/z2/",
      availability: "out of stock",
      fetchedAt: NOW,
    });

    expect((await selectRestockCandidates(db, NOW, "stock")).picked.map((c) => c.variantCode)).toEqual(["Z2"]);
  });

  it("kandidát bez feed riadku (mimo feedu) sa vyberie ako predtým — chýbajúci signál nie je rozpor", async () => {
    await seedSupplierStock();
    await seedVariant("Z3");

    expect((await selectRestockCandidates(db, NOW, "stock")).picked.map((c) => c.variantCode)).toEqual(["Z3"]);
  });

  // issue 329 — história prepnutí teraz nesie aj odkaz na náš produkt z
  // feedu, chýbajúci feed riadok sa nesmie zamlčať výnimkou/pádom.
  it("história prepnutí nesie priamu adresu z feedu a bez nej riadok nezahodí", async () => {
    await seedSupplierStock();
    await seedVariant("V1");
    await seedVariant("V2");
    await db.insert(shopProductUrl).values({ code: "V1", url: "https://www.forestshop.sk/v1/", fetchedAt: NOW });

    await runRestock({ db, now: NOW, config: CONFIG, importToShoptet: okImport });

    const udalosti = await listRestockEvents(db, 200);
    expect(
      Object.fromEntries(udalosti.map((u) => [u.variantCode, u.ourUrl])),
    ).toEqual({ V1: "https://www.forestshop.sk/v1/", V2: null });
  });
});
