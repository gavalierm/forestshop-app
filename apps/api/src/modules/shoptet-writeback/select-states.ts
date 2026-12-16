import { and, eq, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { pairingDecisions, variants } from "../../db/schema.js";
import { log } from "../../logger.js";
import {
  availabilityTextCleanup,
  availabilityWrite,
  isSaleEndedVariant,
  pickVisibleSaleEndedVariant,
  type AvailabilityField,
  type StoredAvailabilityTexts,
} from "../shop-availability/states.js";
import { dedupeStateRowsByCode, type StateCsvRow, type StateStockColumn } from "./csv.js";
import { shopPieces, shopPiecesOrUnknown, type SaleEndedShopStock } from "./sale-ended-shop-stock.js";
import { supplierWarehouseOfColumn } from "./supplier-warehouse.js";

/** Terminálne rozhodnutia Párovania, ktoré majú stavový zápis. */
type StateWritebackStatus = "unavailable" | "discontinued";

export interface SelectedStateWriteback {
  /** productKey of every decision with at least one row below — marked
   * `stateSyncedAt` after a CONFIRMED successful import of its rows
   * (run-state-writeback.ts). */
  readonly productKeys: readonly string[];
  /** Rozhodnutie „Nie je skladom" pre produkt, ktorého VŠETKY živé veľkosti
   * sú už ukončené (`isSaleEndedVariant`) — nie je čo zapísať, smie sa
   * označiť hneď (inak by sa vyberalo donekonečna). */
  readonly noopProductKeys: readonly string[];
  /** Riadky pre buildStatesCsv — každý nesie len stĺpce, ktoré pre svoj
   * produkt mení (`groupStateRowsByColumns` ich rozdelí na importy). */
  readonly rows: readonly StateCsvRow[];
  /** Vyprázdňovacie fázy (`buildClearAvailabilityCsv`, applyEmptyValues 1)
   * po hlavných fázach, podľa `availabilityTextCleanup` nad uloženými textami
   * z posledného importu (rozhodnutie majiteľa 5. a 7. 12. 2026) pre KAŽDÝ
   * zapisovaný riadok (rozhodnutie produktu, značka veľkosti aj čakajúci
   * „Predaj skončil", `legacyTextCleanup`): `availabilityInStock` ukončeného
   * riadku s akýmkoľvek textom a riadku so zásobou 0 s presne „Skladom" /
   * „Momentálne vypredané"; `availabilityOutOfStock` riadku so zásobou 0 s
   * presne týmito textami. */
  readonly clearRows: readonly ClearAvailabilityRow[];
  /** Kódy zapisovaných riadkov s iným ručným textom dostupnosti — appka ho
   * nemení, iba ohlási (log + výsledok behu). */
  readonly customTextCodes: readonly string[];
  /** „Predaj skončil" pri produkte s kusmi v sklade predajne (len viac
   * skladov): riadky nesú iba 0 v sklade dodávateľov, rozhodnutie ostáva
   * čakajúce (neoznačí sa) a vznikne karta. */
  readonly pendingSaleEnded: readonly SaleEndedShopStock[];
  /** Ručné značky veľkostí z tlačidla „Dodávateľ nemá", ktoré riadky (`sizeMark`)
   * zapisujú — po úspechu sa označia (`markSizeMarksSynced`). */
  readonly sizeMarkCodes: readonly string[];
  /** Značky ukončených veľkostí — niet čo zapísať, označia sa hneď. */
  readonly sizeMarkNoopCodes: readonly string[];
}

export interface ClearAvailabilityRow {
  /** Produkt riadku — nejde do CSV, slúži na označenie `stateSyncedAt` po úspechu. */
  readonly productKey: string;
  readonly code: string;
  /** Pole dostupnosti, ktoré sa vyprázdni (jeden import na pole). */
  readonly field: AvailabilityField;
  /** Riadok značky veľkosti — po úspechu sa neoznačuje rozhodnutie produktu. */
  readonly sizeMark?: true;
}

// Viditeľnosti produktu, pri ktorých „Už sa nebude predávať" nastaví
// `detailOnly` (stránka ostáva kvôli Google). Skrytý/blokovaný produkt ostáva,
// ako je — stĺpec `productVisibility` sa preň vôbec neposiela.
const DETAIL_ONLY_SOURCE_VISIBILITIES: readonly string[] = ["visible", "detailOnly"];

interface DecisionVariant {
  readonly productKey: string;
  readonly status: StateWritebackStatus;
  readonly decisionUpdatedAt: Date;
  readonly code: string;
  readonly name: string;
  readonly sizeLabel: string | null;
  readonly stockByWarehouse: Readonly<Record<string, number>> | null;
  readonly pairCode: string | null;
  readonly state: "sellable" | "out_of_stock" | "discontinued";
  readonly productVisibility: string;
  readonly variantVisibility: string;
  readonly exportRow: number | null;
  readonly availabilityText: string;
  readonly availabilityInStockText: string;
  readonly availabilityOutOfStockText: string;
}

/**
 * „📦 Nie je skladom" → vypredané (`availabilityWrite("sold_out")` — IBA
 * zásoba 0, rozhodnutie majiteľa 7. 12. 2026) pre KAŽDÚ NEukončenú veľkosť
 * produktu. Ukončená VEĽKOSŤ (`isSaleEndedVariant` —
 * skrytá veľkosť alebo uložený text „Predaj skončil") sa nedotkne, inak by sa
 * jej prepísal text „Predaj skončil". Rozhoduje veľkosť, nie `state`: vypredaná
 * veľkosť SKRYTÉHO/blokovaného produktu je `discontinued` len kvôli
 * viditeľnosti produktu a zásobu 0 dostať musí. `productVisibility` sa
 * NEPOSIELA (predtým `visible` zobrazilo aj produkt, ktorý majiteľ skryl).
 */
function unavailableVariants(productVariants: readonly DecisionVariant[]): DecisionVariant[] {
  return productVariants.filter((v) => !isSaleEndedVariant(v));
}

function unavailableRows(written: readonly DecisionVariant[]): StateCsvRow[] {
  const write = availabilityWrite("sold_out");
  return written.map((v) => ({ productKey: v.productKey, code: v.code, pairCode: v.pairCode ?? "", ...write }));
}

/**
 * „🚫 Už sa nebude predávať" → „Predaj skončil" pre VŠETKY varianty produktu
 * (rozhodnutie majiteľa 5. 12. 2026): zásoba 0, `availabilityOutOfStock`
 * „Predaj skončil", `availabilityInStock` sa v tomto riadku NEPOSIELA (prázdne
 * ho vyprázdni až vyprázdňovacia fáza, `clearRows`). Viditeľnosť variantu 0
 * okrem PRESNE JEDNEJ veľkosti s 1 — všetky skryté = stránka vráti HTTP 404;
 * ktorá, vyberá `pickVisibleSaleEndedVariant` (viditeľná dnes, inak prvá v
 * poradí riadkov exportu). Produkt bez variantov (prázdny `pairCode`) stĺpec
 * `variantVisibility` nedostane (niet čo skryť).
 * `productVisibility=detailOnly` LEN keď je produkt dnes `visible`/`detailOnly`.
 */
function discontinuedRows(productVariants: readonly DecisionVariant[]): StateCsvRow[] {
  const write = availabilityWrite("sale_ended");
  const hasVariants = productVariants.some((v) => (v.pairCode ?? "") !== "");
  const keepsPage = productVariants.every((v) => DETAIL_ONLY_SOURCE_VISIBILITIES.includes(v.productVisibility));
  const visible = pickVisibleSaleEndedVariant(productVariants);
  return productVariants.map((v) => ({
    productKey: v.productKey,
    code: v.code,
    pairCode: v.pairCode ?? "",
    ...write,
    ...(keepsPage ? { productVisibility: "detailOnly" as const } : {}),
    ...(hasVariants ? { variantVisibility: v.code === visible.code ? ("1" as const) : ("0" as const) } : {}),
  }));
}

/**
 * "Zmenilo sa niečo od posledného úspešného stavového zápisu?" (issue 387 E7)
 * — mirror `selectChangedSupplierLinks` (select-changes.ts), len nad
 * `pairing_decision` namiesto `product_supplier_link_override`.
 * `state_synced_at IS NULL` = ešte nikdy odoslané; `state_synced_at <
 * updated_at` = odoslané, ale odvtedy rozhodnutie znova zmenené
 * (`pairing-review/decisions.ts`'s `upsertPairingDecisionRow` nuluje
 * `state_synced_at` pri KAŽDEJ zmene). LEN terminálne rozhodnutia
 * (unavailable/discontinued) — `good`/`manual` nikdy stavovú CSV riadok
 * nedostanú (idú cez existujúci `internalNote` zápis, issue 122).
 */
export async function selectChangedStateDecisions(db: Database, stockColumn: StateStockColumn | null): Promise<SelectedStateWriteback> {
  const supplierWarehouse = stockColumn === null ? null : supplierWarehouseOfColumn(stockColumn);
  const changedCondition = and(
    inArray(pairingDecisions.status, ["unavailable", "discontinued"]),
    or(isNull(pairingDecisions.stateSyncedAt), lt(pairingDecisions.stateSyncedAt, pairingDecisions.updatedAt)),
  );

  const rows = await db
    .select({
      code: variants.code,
      name: variants.name,
      sizeLabel: variants.sizeLabel,
      stockByWarehouse: variants.stockByWarehouse,
      pairCode: variants.pairCode,
      state: variants.state,
      productVisibility: variants.productVisibility,
      variantVisibility: variants.variantVisibility,
      exportRow: variants.exportRow,
      availabilityText: variants.availabilityText,
      availabilityInStockText: variants.availabilityInStockText,
      availabilityOutOfStockText: variants.availabilityOutOfStockText,
      status: pairingDecisions.status,
      productKey: pairingDecisions.productKey,
      decisionUpdatedAt: pairingDecisions.updatedAt,
    })
    .from(pairingDecisions)
    .innerJoin(variants, eq(variants.productKey, pairingDecisions.productKey))
    // issue 465: rovnaká missing_since diera ako v linkovej ceste
    // (`select-changes.ts`) — variant zmiznutý zo Shoptetu (`missing_since`)
    // sa do stavovej CSV NIKDY neposiela, inak by mŕtvy kód otrávil celú
    // all-or-nothing dávku (`run-state-writeback.ts` pri zlyhaní neoznačí NIČ →
    // donekonečna). Produkt so VŠETKÝMI variantmi missing emituje 0 riadkov →
    // padne do existujúcej „anomália bez variantu" vetvy nižšie (preskočí sa +
    // zaloguje, neotrávi nič) — konzistentné so súčasnou štruktúrou tejto cesty.
    // Viditeľná veľkosť sa preto vyberá LEN zo živých variantov.
    .where(and(changedCondition, isNull(variants.missingSince)))
    .orderBy(variants.code);

  const byProduct = new Map<string, DecisionVariant[]>();
  for (const row of rows) {
    // `changedCondition`'s `inArray(status, ["unavailable","discontinued"])`
    // zaručuje toto zúženie za behu — TS to sám odvodiť nevie (stĺpec je
    // celý `pairing_decision_status` enum).
    const variant: DecisionVariant = { ...row, status: row.status as StateWritebackStatus };
    const list = byProduct.get(row.productKey);
    if (list === undefined) byProduct.set(row.productKey, [variant]);
    else list.push(variant);
  }

  const productKeys: string[] = [];
  const noopProductKeys: string[] = [];
  const awaitingImportProductKeys: string[] = [];
  const stateRows: StateCsvRow[] = [];
  const pendingSaleEnded: SaleEndedShopStock[] = [];
  const storedTexts = new Map<string, StoredAvailabilityTexts>(rows.map((r) => [r.code, r]));
  for (const [productKey, productVariants] of byProduct) {
    const first = productVariants[0];
    if (first === undefined) continue;
    const discontinued = first.status === "discontinued";
    // Predaj skončil pri kusoch v predajni (len viac skladov, rozhodnutie
    // majiteľa 16. 12. 2026): iba 0 v sklade dodávateľov pri všetkých
    // veľkostiach (bez textu, bez skrytia, bez detailOnly), rozhodnutie čaká.
    // Veľkosť, ktorá už má 0 v sklade dodávateľov (DB po zápise,
    // `recordWrittenStock`), sa neposiela znova. Stará hodnota 999999 v
    // predajni (`SHOP_LEGACY_STOCK_MIN`) = kusy neznáme, tiež sa čaká.
    if (discontinued && supplierWarehouse !== null) {
      const withPieces = productVariants.filter((v) => shopPieces(v.stockByWarehouse, supplierWarehouse) > 0);
      if (withPieces.length > 0) {
        pendingSaleEnded.push({
          productKey,
          productName: first.name,
          decisionUpdatedAt: first.decisionUpdatedAt,
          sizes: withPieces.map((v) => ({ label: v.sizeLabel ?? v.code, pieces: shopPiecesOrUnknown(v.stockByWarehouse, supplierWarehouse) })),
        });
        const write = availabilityWrite("sold_out");
        stateRows.push(
          ...productVariants
            .filter((v) => v.stockByWarehouse?.[supplierWarehouse] !== write.stock)
            .map((v) => ({ productKey, code: v.code, pairCode: v.pairCode ?? "", ...write })),
        );
        continue;
      }
    }
    // Poistka pred prvým importom po nasadení: variant bez uloženého poradia
    // riadku (`export_row` NULL — ešte nebol importovaný so stĺpcami
    // `variant_visibility`/`export_row`) nedáva podklad na výber JEDINEJ
    // viditeľnej veľkosti (`pickVisibleSaleEndedVariant`). Produkt sa preskočí
    // a NEoznačí — ďalší beh po katalógovom importe ho zapíše.
    if (discontinued && productVariants.some((v) => v.exportRow === null)) {
      awaitingImportProductKeys.push(productKey);
      continue;
    }
    const written = discontinued ? productVariants : unavailableVariants(productVariants);
    if (written.length === 0) {
      noopProductKeys.push(productKey);
      continue;
    }
    productKeys.push(productKey);
    stateRows.push(...(discontinued ? discontinuedRows(written) : unavailableRows(written)));
  }
  if (noopProductKeys.length > 0) {
    log.warn(
      { noopProductKeys },
      "shoptet stavový zápis: „Dodávateľ nemá skladom“ pre produkt, ktorého všetky živé veľkosti sú ukončené (skrytá veľkosť alebo text Predaj skončil) — nič sa nezapíše, označí sa ako synchronizované",
    );
  }
  if (awaitingImportProductKeys.length > 0) {
    log.warn(
      { awaitingImportProductKeys },
      "shoptet stavový zápis: „Predaj skončil“ pre produkt s variantom bez uloženého poradia exportu (pred prvým katalógovým importom so stĺpcom export_row) — preskočené, neoznačené, zapíše sa po ďalšom importe",
    );
  }

  // rovnaký "anomália bez variantu" pozorovací log ako
  // `selectChangedSupplierLinks` (select-changes.ts, review of PR 140) —
  // produkt bez variantov je dátová anomália, nikdy normálny prípad.
  const changedDecisions = await db
    .select({ productKey: pairingDecisions.productKey })
    .from(pairingDecisions)
    .where(changedCondition);
  const skipped = changedDecisions.map((d) => d.productKey).filter((key) => !byProduct.has(key));
  if (skipped.length > 0) {
    log.warn(
      { skippedProductKeys: skipped },
      "shoptet stavový zápis: preskočené zmenené rozhodnutia bez žiadneho variantu (dátová anomália)",
    );
  }

  const sizeMarks = await selectSizeMarks(db);
  for (const v of sizeMarks.rows) stateRows.push(v);
  for (const [code, texts] of sizeMarks.texts) if (!storedTexts.has(code)) storedTexts.set(code, texts);

  const { clearRows, customTextCodes } = legacyTextCleanup(stateRows, storedTexts);
  if (customTextCodes.length > 0) {
    log.warn(
      { customTextCodes },
      "shoptet stavový zápis: zapisovaná veľkosť má iný ručný text dostupnosti (nie Skladom / Momentálne vypredané) — text ostáva bez zmeny, posúď ho v Shoptete",
    );
  }

  return {
    productKeys,
    noopProductKeys,
    rows: stateRows,
    clearRows,
    customTextCodes,
    pendingSaleEnded,
    sizeMarkCodes: sizeMarks.rows.map((r) => r.code),
    sizeMarkNoopCodes: sizeMarks.noopCodes,
  };
}

/**
 * Vyprázdnenie starých textov dostupnosti pre KAŽDÝ riadok, ktorý stavový zápis
 * zapíše (po `dedupeStateRowsByCode`, ako hlavné fázy): rozhodnutie produktu,
 * značka veľkosti aj čakajúci „Predaj skončil" (recenzia, nález 1). Riadok s
 * textom „Predaj skončil" je ukončený, inak zásoba 0. Vyprázdňuje sa LEN
 * neprázdne pole (`availabilityTextCleanup`).
 */
function legacyTextCleanup(
  stateRows: readonly StateCsvRow[],
  storedTexts: ReadonlyMap<string, StoredAvailabilityTexts>,
): { readonly clearRows: readonly ClearAvailabilityRow[]; readonly customTextCodes: readonly string[] } {
  const clearRows: ClearAvailabilityRow[] = [];
  const customTextCodes: string[] = [];
  for (const row of dedupeStateRowsByCode(stateRows)) {
    const stored = storedTexts.get(row.code);
    if (stored === undefined) continue;
    const cleanup = availabilityTextCleanup(row.availabilityOutOfStock === undefined ? "sold_out" : "sale_ended", stored);
    for (const field of cleanup.clear) clearRows.push({ productKey: row.productKey, code: row.code, field, ...(row.sizeMark === true ? { sizeMark: true as const } : {}) });
    if (cleanup.custom.length > 0) customTextCodes.push(row.code);
  }
  return { clearRows, customTextCodes };
}

/**
 * Ručné značky veľkostí z tlačidla „Dodávateľ nemá" (`pairing-review/size-marks.ts`),
 * ktoré ešte nie sú v Shoptete (`manual_off_synced_at` chýba alebo je starší
 * než značka): riadok `code;pairCode;<sklad>` = 0 cez ten istý `buildStatesCsv`
 * ako rozhodnutia produktov. Ukončená veľkosť sa nezapisuje (noop). Variant
 * chýbajúci z exportu sa neposiela (issue 465).
 */
async function selectSizeMarks(db: Database): Promise<{
  readonly rows: readonly StateCsvRow[];
  readonly noopCodes: readonly string[];
  readonly texts: ReadonlyMap<string, StoredAvailabilityTexts>;
}> {
  const marked = await db
    .select({
      productKey: variants.productKey,
      code: variants.code,
      pairCode: variants.pairCode,
      variantVisibility: variants.variantVisibility,
      availabilityText: variants.availabilityText,
      availabilityInStockText: variants.availabilityInStockText,
      availabilityOutOfStockText: variants.availabilityOutOfStockText,
    })
    .from(variants)
    .where(
      and(
        isNotNull(variants.manualOffAt),
        or(isNull(variants.manualOffSyncedAt), lt(variants.manualOffSyncedAt, variants.manualOffAt)),
        isNull(variants.missingSince),
      ),
    )
    .orderBy(variants.code);
  const write = availabilityWrite("sold_out");
  return {
    rows: marked
      .filter((v) => !isSaleEndedVariant(v))
      .map((v) => ({ productKey: v.productKey, code: v.code, pairCode: v.pairCode ?? "", ...write, sizeMark: true as const })),
    noopCodes: marked.filter((v) => isSaleEndedVariant(v)).map((v) => v.code),
    texts: new Map(marked.map((v) => [v.code, v])),
  };
}
