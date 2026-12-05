import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { pairingDecisions, variants } from "../../db/schema.js";
import { log } from "../../logger.js";
import { availabilityWrite, pickVisibleSaleEndedVariant } from "../shop-availability/states.js";
import type { StateCsvRow, StateWritebackStatus } from "./csv.js";

export interface SelectedStateWriteback {
  /** productKey of every decision with at least one row below — marked
   * `stateSyncedAt` after a CONFIRMED successful import of its rows
   * (run-state-writeback.ts). */
  readonly productKeys: readonly string[];
  /** Rozhodnutie „Nie je skladom" pre produkt, ktorého VŠETKY živé varianty
   * sú už ukončené (`discontinued`) — nie je čo zapísať, smie sa označiť
   * hneď (inak by sa vyberalo donekonečna). */
  readonly noopProductKeys: readonly string[];
  /** Riadky pre buildStatesCsv — každý nesie len stĺpce, ktoré pre svoj
   * produkt mení (`groupStateRowsByColumns` ich rozdelí na importy). */
  readonly rows: readonly StateCsvRow[];
  /** Tretia fáza „Už sa nebude predávať": varianty, ktorým treba vyprázdniť
   * `availabilityInStock` (`buildClearInStockCsv`, applyEmptyValues 1) —
   * LEN tie, ktorých uložený text z posledného importu nie je prázdny. */
  readonly clearInStockRows: readonly ClearInStockRow[];
}

export interface ClearInStockRow {
  /** Produkt riadku — nejde do CSV, slúži na označenie `stateSyncedAt` po úspechu. */
  readonly productKey: string;
  readonly code: string;
}

// Viditeľnosti produktu, pri ktorých „Už sa nebude predávať" nastaví
// `detailOnly` (stránka ostáva kvôli Google). Skrytý/blokovaný produkt ostáva,
// ako je — stĺpec `productVisibility` sa preň vôbec neposiela.
const DETAIL_ONLY_SOURCE_VISIBILITIES: readonly string[] = ["visible", "detailOnly"];

interface DecisionVariant {
  readonly productKey: string;
  readonly status: StateWritebackStatus;
  readonly code: string;
  readonly pairCode: string | null;
  readonly state: "sellable" | "out_of_stock" | "discontinued";
  readonly productVisibility: string;
  readonly variantVisibility: string;
  readonly exportRow: number | null;
  readonly availabilityInStockText: string;
}

/**
 * „📦 Nie je skladom" → vypredané (`availabilityWrite("sold_out")`) pre KAŽDÝ
 * NEukončený variant produktu. Ukončený variant (`discontinued` — skrytá
 * veľkosť alebo „Predaj skončil") sa nedotkne, inak by sa mu prepísal text
 * „Predaj skončil". `productVisibility` sa NEPOSIELA (predtým `visible` zobrazilo
 * aj produkt, ktorý majiteľ skryl).
 */
function unavailableRows(productVariants: readonly DecisionVariant[]): StateCsvRow[] {
  const write = availabilityWrite("sold_out");
  return productVariants
    .filter((v) => v.state !== "discontinued")
    .map((v) => ({ productKey: v.productKey, code: v.code, pairCode: v.pairCode ?? "", status: v.status, ...write }));
}

/**
 * „🚫 Už sa nebude predávať" → „Predaj skončil" pre VŠETKY varianty produktu
 * (rozhodnutie majiteľa 5. 12. 2026): zásoba 0, `availabilityOutOfStock`
 * „Predaj skončil", `availabilityInStock` sa v tomto riadku NEPOSIELA (prázdne
 * ho vyprázdni až tretia fáza, `clearInStockRows`). Viditeľnosť variantu 0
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
    status: v.status,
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
export async function selectChangedStateDecisions(db: Database): Promise<SelectedStateWriteback> {
  const changedCondition = and(
    inArray(pairingDecisions.status, ["unavailable", "discontinued"]),
    or(isNull(pairingDecisions.stateSyncedAt), lt(pairingDecisions.stateSyncedAt, pairingDecisions.updatedAt)),
  );

  const rows = await db
    .select({
      code: variants.code,
      pairCode: variants.pairCode,
      state: variants.state,
      productVisibility: variants.productVisibility,
      variantVisibility: variants.variantVisibility,
      exportRow: variants.exportRow,
      availabilityInStockText: variants.availabilityInStockText,
      status: pairingDecisions.status,
      productKey: pairingDecisions.productKey,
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
  const stateRows: StateCsvRow[] = [];
  const clearInStockRows: ClearInStockRow[] = [];
  for (const [productKey, productVariants] of byProduct) {
    const first = productVariants[0];
    if (first === undefined) continue;
    const discontinued = first.status === "discontinued";
    const emitted = discontinued ? discontinuedRows(productVariants) : unavailableRows(productVariants);
    if (emitted.length === 0) {
      noopProductKeys.push(productKey);
      continue;
    }
    productKeys.push(productKey);
    stateRows.push(...emitted);
    // Prázdne pole netreba posielať — vyprázdňovací import len pre neprázdne.
    if (discontinued) {
      for (const v of productVariants) {
        if (v.availabilityInStockText !== "") clearInStockRows.push({ productKey, code: v.code });
      }
    }
  }
  if (noopProductKeys.length > 0) {
    log.warn(
      { noopProductKeys },
      "shoptet stavový zápis: „Nie je skladom“ pre produkt, ktorého všetky živé varianty sú ukončené — nič sa nezapíše, označí sa ako synchronizované",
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

  return { productKeys, noopProductKeys, rows: stateRows, clearInStockRows };
}
