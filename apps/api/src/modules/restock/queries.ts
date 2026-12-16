// Výber produktov, ktoré sa smú zapnúť späť na „Skladom" (issue 213).
//
// Toto je najcitlivejšie miesto celej automatizácie: zlý výber zapne na živom
// e-shope produkt, ktorý majiteľ vedome vypol. Preto sa každá podmienka
// kontroluje pozitívne (musí platiť), nikdy sa nič nepredpokladá.

import { and, asc, desc, eq, inArray, isNull, lte, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { pairingDecisions, pairingVariantLinks, products, productSupplierLinkOverrides, restockEvents, shopProductUrl, supplierStock, variants } from "../../db/schema.js";
import { PREORDER_MARKERS } from "../catalog/availability.js";
import { FEED_IN_STOCK } from "../catalog/feed-cross-check.js";
import { effectiveSupplierLinkSql } from "../orders/effective-supplier-link.js";
import { SALE_ENDED_MARKER } from "../shop-availability/states.js";
import type { StateStockColumn } from "../shoptet-writeback/csv.js";
import { supplierWarehouseOfColumn } from "../shoptet-writeback/supplier-warehouse.js";
import {
  CONFIRMATION_MAX_AGE_HOURS,
  MAX_PER_RUN,
  SELLABLE_VISIBILITY,
} from "./constants.js";

/**
 * Prečo je variant kandidátom (issue 527) — z tej istej SQL podmienky ako
 * `WHERE` (`allRestockCandidates`): predobjednávka (`sellable` + text
 * predobjednávky), inak vypnutá vetva (`switchOnBranch`).
 */
export type RestockCandidateReason = "out_of_stock" | "preorder";

export interface RestockCandidate {
  readonly variantCode: string;
  readonly pairCode: string | null;
  readonly productName: string;
  readonly supplier: string | null;
  readonly supplierLink: string;
  readonly supplierAvailabilityText: string;
  readonly supplierPrice: string | null;
  readonly confirmedAt: Date;
  /**
   * Priama adresa detailu NÁŠHO produktu z feedu pre porovnávače (issue 220),
   * alebo `null`, keď kód vo feede nie je. `null` NIE JE chyba — 626
   * viditeľných variantov vo feede nie je a tie na obrazovke padnú späť na
   * vyhľadávanie podľa kódu.
   */
  readonly ourUrl: string | null;
  /** Vypredaný, alebo predobjednávkový (issue 526/527). */
  readonly reason: RestockCandidateReason;
}

export interface RestockCandidates {
  /** Prvých `limit` kandidátov — presne tie, ktoré sa v tomto behu prepnú. */
  readonly picked: readonly RestockCandidate[];
  /** Koľko kandidátov spĺňalo všetko, ale neprešlo cez strop. */
  readonly overLimit: number;
}

export interface RestockSupplierCount {
  readonly name: string;
  readonly count: number;
}

export interface RestockWaitingPage {
  /** Koľko kandidátov zostáva po filtri (nie veľkosť stránky). */
  readonly total: number;
  readonly rows: readonly RestockCandidate[];
  /** Dodávatelia s počtami cez CELÝ zoznam, nikdy len cez stránku. */
  readonly suppliers: readonly RestockSupplierCount[];
}

const NO_SUPPLIER_LABEL = "(bez dodávateľa)";

/**
 * Riadok `supplier_stock` patriaci variantu: efektívny odkaz (issue 565 —
 * `effectiveSupplierLinkSql`, JEDINÁ definícia na SQL strane) a buď VLASTNÁ
 * veľkosť variantu, alebo plošný riadok (prázdny `size_label`, issue 224).
 * Dotaz musí mať v JOIN zozname PRED týmto `innerJoin`-om
 * `pairing_variant_link`, `pairing_decision` aj
 * `product_supplier_link_override` (fragment na ne odkazuje). Zdieľa ho
 * výber kandidátov aj značka ručného vypnutia (`manual-off.ts`).
 */
export const supplierStockOfVariant: SQL = and(
  eq(supplierStock.link, effectiveSupplierLinkSql),
  or(eq(supplierStock.sizeLabel, sql<string>`coalesce(${variants.sizeLabel}, '')`), eq(supplierStock.sizeLabel, "")),
) as SQL;

/**
 * Dodávateľ potvrdene má tovar: ÚSPEŠNÁ kontrola (`ok`), dostupnosť
 * `available` a potvrdenie nie staršie než `CONFIRMATION_MAX_AGE_HOURS` k
 * času `now`. `unknown` ani zlyhaná kontrola sa nikdy nerátajú.
 */
export function supplierConfirmedAvailable(now: Date): SQL {
  const oldestAcceptable = new Date(now.getTime() - CONFIRMATION_MAX_AGE_HOURS * 3_600_000);
  return and(
    eq(supplierStock.ok, true),
    eq(supplierStock.availability, "available"),
    sql`${supplierStock.confirmedAt} is not null`,
    sql`${supplierStock.confirmedAt} >= ${oldestAcceptable}`,
    sql`${supplierStock.confirmedAt} <= ${now}`,
  ) as SQL;
}

/**
 * ŽIADNY uložený text dostupnosti variantu (`availability_text`,
 * `availability_in_stock_text`, `availability_out_of_stock_text`) neobsahuje
 * značku „predaj skončil" (`SALE_ENDED_MARKER` — „Predaj skončil" aj
 * historické „Predaj výrobku skončil"), bez ohľadu na `state`. Zmiešaný starý
 * tvar (napr. `availabilityInStock` „Predaj skončil" a `availabilityOutOfStock`
 * „Momentálne vypredané" pri zásobe 0) sa odvodí ako `out_of_stock`, ale
 * zápis „predáva sa" by mu zásobou 999999 vrátil predaj, ktorý majiteľ ukončil. Texty sú `notNull` (schema-catalog.ts).
 */
export const noSaleEndedText: SQL = and(
  ...[variants.availabilityText, variants.availabilityInStockText, variants.availabilityOutOfStockText].map(
    (column) => sql`lower(${column}) not like ${`%${SALE_ENDED_MARKER}%`}`,
  ),
) as SQL;

/**
 * issue 226: Shoptetov VLASTNÝ feed pre porovnávače NEHOVORÍ „in stock".
 * Relevantné LEN pre vypredanú vetvu — tam je feed „in stock" skutočný rozpor
 * (naše `out_of_stock` odvodenie sa vie mýliť, issue 219) a kandidátom sa
 * variant nesmie stať, kým sa rozpor nevysvetlí. Pre predobjednávku sme
 * `sellable`, takže feed „in stock" je ZHODA (`compareStateToFeed`), nie
 * rozpor — vylúčiť na ňom kandidáta by ticho zahodilo predobjednávky (issue
 * 526 review). Chýbajúci feed riadok (626 viditeľných variantov, issue 220)
 * NIE JE rozpor. `IS NULL` musí byť explicitné — `!= 'in stock'` samo o sebe
 * vyhodnotí NULL (žiadny feed riadok) na NULL, čo by WHERE ticho zahodilo.
 * Dotaz musí mať LEFT JOIN `shop_product_url` na kód variantu.
 */
const feedNotInStock: SQL = or(isNull(shopProductUrl.availability), ne(shopProductUrl.availability, FEED_IN_STOCK)) as SQL;

/** Vypredaná vetva výberu kandidátov: `out_of_stock` a feed nehlási „in stock". */
export const soldOutRestockBranch: SQL = and(eq(variants.state, "out_of_stock"), feedNotInStock) as SQL;

/** Kusy v sklade `warehouse` z posledného importu (chýbajúci údaj = 0). */
export function warehouseStockSql(warehouse: string): SQL {
  return sql`coalesce((${variants.stockByWarehouse} ->> ${warehouse})::integer, 0)`;
}

/**
 * Vypnutá vetva pri e-shope s VIACERÝMI skladmi: sklad dodávateľov je vypínač
 * (1000 má / 0 nemá), takže kandidátom na zapnutie je veľkosť s 0 v sklade
 * dodávateľov bez ohľadu na kusy v predajni (súčet môže byť kladný aj
 * záporný). Ukončená veľkosť (`discontinued`) nie. Feed (`feedNotInStock`)
 * platí ako pri jednom sklade, keď je variant celkovo vypredaný.
 */
function supplierEmptyBranch(warehouse: string): SQL {
  return and(
    lte(warehouseStockSql(warehouse), 0),
    ne(variants.state, "discontinued"),
    or(ne(variants.state, "out_of_stock"), feedNotInStock),
  ) as SQL;
}

/** Vetva „zapnúť" podľa tvaru e-shopu: jeden sklad `soldOutRestockBranch`, viac skladov `supplierEmptyBranch`. */
export function switchOnBranch(column: StateStockColumn): SQL {
  const warehouse = supplierWarehouseOfColumn(column);
  return warehouse === null ? soldOutRestockBranch : supplierEmptyBranch(warehouse);
}

/**
 * Ručná značka má prednosť pred automatikou (rozhodnutie majiteľa 16. 12. 2026):
 * produkt s rozhodnutím Párovania „Dodávateľ nemá skladom" alebo „Predaj
 * skončil" (`pairing_decision.status` unavailable/discontinued) automatika
 * nezapína ani nevypína. Dotaz musí mať LEFT JOIN `pairing_decision`.
 */
const noTerminalDecision: SQL = or(isNull(pairingDecisions.status), notInArray(pairingDecisions.status, ["unavailable", "discontinued"])) as SQL;

/**
 * Varianty, ktoré automatika smie meniť (zapnúť aj vypnúť) — `restockEligible`
 * bez podmienky dodávateľa. Dotaz musí mať LEFT JOIN `pairing_decision`.
 */
export const automationScope: SQL = and(
  // `detailOnly`/`hidden`/… je vedomé „nepredávať" a nikdy sa neprebíja.
  eq(variants.productVisibility, SELLABLE_VISIBILITY),
  // Zapnúť niečo, čo Shoptet už nevidí, nedáva zmysel.
  isNull(variants.missingSince),
  // Ručne vypnutá veľkosť (`manual-off.ts`, tlačidlo „Dodávateľ nemá") sa automaticky nemení.
  isNull(variants.manualOffAt),
  noSaleEndedText,
  noTerminalDecision,
) as SQL;

/**
 * Kódy z `codes`, ktoré automatika STÁLE smie meniť (`automationScope`) —
 * restock ich overí tesne pred nahraním (`restock/run.ts`), lebo tlačidlá
 * (ručná značka veľkosti, rozhodnutie Párovania) zámok zápisu nedržia a
 * mohli ich medzi výberom a nahraním označiť.
 */
export async function automatedCodes(db: Database, codes: readonly string[]): Promise<ReadonlySet<string>> {
  if (codes.length === 0) return new Set();
  const rows = await db
    .select({ code: variants.code })
    .from(variants)
    .leftJoin(pairingDecisions, eq(pairingDecisions.productKey, variants.productKey))
    .where(and(inArray(variants.code, [...codes]), automationScope));
  return new Set(rows.map((row) => row.code));
}

/**
 * Podmienky, ktoré musí spĺňať KAŽDÝ variant, ktorý restock smie zapnúť (obe
 * vetvy). JEDNA definícia pre výber kandidátov (`allRestockCandidates`) aj pre
 * značku ručného vypnutia (`restock/manual-off.ts`), aby sa „čo by restock
 * zapol" a „čo sa označí" nikdy nerozišli. Dotaz musí mať JOINy ako
 * `allRestockCandidates` (`supplierStockOfVariant`).
 */
export function restockEligible(now: Date): SQL {
  return and(automationScope, supplierConfirmedAvailable(now)) as SQL;
}

/**
 * Kandidát musí spĺňať VŠETKO naraz:
 *  - náš stav je `out_of_stock` (vypredané) ALEBO predobjednávka (issue 526:
 *    `sellable` + `availability_text` obsahuje „Predobjednávka") — už bežne
 *    predajný variant sa neprepína, z čoho plynie idempotencia: vypredaný
 *    variant po zápise zásoby 999999 ďalší katalógový import odvodí
 *    `sellable`; predobjednávkovému restock po zápise vyprázdni pole s
 *    predobjednávkovým textom (`run.ts`, tvar „predáva sa" od rozhodnutia
 *    majiteľa 7. 12. 2026 sú prázdne polia), takže LIKE prestane sedieť. Kým
 *    vyprázdnenie neprejde, ostáva kandidátom a ďalší beh ho zopakuje;
 *  - `restockEligible` (spoločné so značkou ručného vypnutia):
 *    - `product_visibility` je presne `visible` — `detailOnly`/`hidden`/…
 *      je vedomé „nepredávať" a nikdy sa neprebíja;
 *    - variant nechýba z exportu (`missing_since IS NULL`) — zapnúť niečo, čo
 *      Shoptet už nevidí, nedáva zmysel;
 *    - variant NIE JE ručne vypnutý (`manual_off_at IS NULL`, rozhodnutie
 *      majiteľa 3. 12. 2026): zásoba mu klesla na 0, kým ho dodávateľ
 *      potvrdene mal — vypol ho človek alebo iná cesta, nie dodávateľ, takže
 *      ho automatika nezapne (namiesto toho je karta na Upozorneniach,
 *      `manual-off.ts`). Skrytá veľkosť (`variantVisibility` 0 = predaj
 *      skončil) je `discontinued`, takže ju vylúči už kotva na `state`;
 *    - žiadny uložený text dostupnosti neobsahuje „skon" (`noSaleEndedText`,
 *      aj zmiešaný starý ukončený tvar s inak vypredaným stavom);
 *    - dodávateľská linka má ÚSPEŠNÚ kontrolu (`ok`), dostupnosť `available`
 *      a potvrdenie nie staršie než `CONFIRMATION_MAX_AGE_HOURS`;
 *  - IBA pre VYPREDANÚ vetvu (`soldOutRestockBranch`): Shoptetov VLASTNÝ feed
 *    pre porovnávače (issue 226) NEHOVORÍ "in stock" (`feedNotInStock`) —
 *    keď feed hlási skladom pre variant, ktorý MY vedieme ako vypredaný, naše
 *    odvodenie je podozrivé (presne trieda chyby z issue 219). Pre
 *    PREDOBJEDNÁVKU sa tento guard NEAPLIKUJE (issue 526).
 *
 * `unknown` (stránka sa načítala, ale nič sa z nej nedalo vyčítať) ani
 * zlyhaná kontrola NIKDY neprepnú produkt — to je celý zmysel toho, že sme
 * odmietli AI dohady.
 *
 * Každý `code` sa vráti najviac raz — Shoptet zruší CELÝ import pri
 * duplicitnom kóde a katalóg obsahuje produkty zdieľajúce kódy variantov.
 */
async function allRestockCandidates(db: Database, now: Date, column: StateStockColumn | null): Promise<readonly RestockCandidate[]> {
  // Viac skladov bez známeho skladu dodávateľov: zápis by sa aj tak zastavil.
  if (column === null) return [];
  // issue 565: efektívny odkaz má JEDINÚ definíciu na SQL strane —
  // `effectiveSupplierLinkSql` (`orders/effective-supplier-link.ts`), zhodnú s
  // `collectSupplierLinks` (`supplier-stock/links.ts`) aj `resolveEffectiveSupplierLink`.
  // Poradie: split per-veľkosť linka → `product_supplier_link_override.url` →
  // URL z `internal_note`. Predtým tu bola vlastná kópia coalesce BEZ override —
  // produkt s override odkazom (Vyhľadať, issue 239/240) sa scrapoval, ale reštok
  // ho pri JOINe `supplier_stock.link = link` nikdy nenašiel. Fragment odkazuje na
  // `product_supplier_link_override`/`pairing_variant_link`/`pairing_decision`,
  // preto sú tie tabuľky v JOIN zozname nižšie PRED `supplier_stock` innerJoinom
  // (`supplierStockOfVariant` vyššie).

  // issue 526: predobjednávkový produkt ostáva `sellable` (zákazník ho smie
  // objednať), ale automatizácia ho má sledovať rovnako ako vypredané. Marker
  // žije v `availability.ts` — jeden zdroj interpretácie textu, aby sa SQL
  // nikdy nerozišlo s odvodením stavu. Match beží na `lower(...)` texte
  // (`availability_text` je `notNull`). `?? sql\`false\`` je fail-closed
  // poistka: keby `PREORDER_MARKERS` bol prázdny, `or(...[])` je v drizzle
  // `undefined` a `and(state='sellable', undefined)` by skolabovalo na holé
  // `state='sellable'` (kandidátom by sa stal KAŽDÝ predajný variant). `false`
  // namiesto toho znamená „žiadny predobjednávkový kandidát", nikdy „všetky".
  const isPreorderText =
    or(...PREORDER_MARKERS.map((marker) => sql`lower(${variants.availabilityText}) like ${`%${marker}%`}`)) ??
    sql`false`;

  const preorderBranch = and(eq(variants.state, "sellable"), isPreorderText) as SQL;
  const rows = await db
    .select({
      variantCode: variants.code,
      pairCode: variants.pairCode,
      productName: variants.name,
      supplier: products.supplier,
      supplierLink: supplierStock.link,
      supplierAvailabilityText: supplierStock.availabilityText,
      supplierPrice: supplierStock.price,
      confirmedAt: supplierStock.confirmedAt,
      ourUrl: shopProductUrl.url,
      // issue 527: predobjednávka má prednosť — pri viacerých skladoch môže mať
      // predobjednávkový variant aj 0 v sklade dodávateľov a text sa má vyprázdniť.
      reason: sql<RestockCandidateReason>`case when ${preorderBranch} then 'preorder' else 'out_of_stock' end`,
    })
    .from(variants)
    .innerJoin(products, eq(variants.productKey, products.key))
    // issue 423 + 565: LEFT JOINy PRED `supplierStock` innerJoinom — jeho ON
    // klauzula (`supplierStockOfVariant`) referencuje
    // `effectiveSupplierLinkSql`, ktorý referencuje tieto tabuľky
    // (`pairing_variant_link`, `pairing_decision`) a nižšie
    // `product_supplier_link_override`, takže musia byť v JOIN zozname skôr.
    .leftJoin(pairingVariantLinks, eq(pairingVariantLinks.code, variants.code))
    .leftJoin(pairingDecisions, eq(pairingDecisions.productKey, products.key))
    // issue 565: override odkaz (Vyhľadať → detail produktu, issue 239/240) je
    // druhá vetva `effectiveSupplierLinkSql` — musí byť v JOIN zozname PRED
    // `supplier_stock` innerJoinom, ktorého ON klauzula naň odkazuje. LEFT:
    // produkt bez override tak nevypadne, `coalesce` padne na `internal_note`.
    .leftJoin(productSupplierLinkOverrides, eq(productSupplierLinkOverrides.productKey, products.key))
    // issue 224: odkaz s pravidlom na veľkosti nesie VIAC riadkov naraz —
    // jeden na KAŽDÚ našu veľkosť. Variant sa spáruje buď na SVOJU vlastnú
    // veľkosť (`size_label = coalesce(variant.size_label,'')`), alebo na
    // blanket riadok (`size_label = ''`) pre linky bez rozlíšenia veľkosti.
    // Tieto dve vetvy sa pre TEN ISTÝ odkaz nikdy nestretnú naraz — `run.ts`
    // pre každý odkaz zapíše VÝHRADNE jednu z týchto dvoch stratégií a
    // zvyšné riadky vymaže.
    .innerJoin(supplierStock, supplierStockOfVariant)
    // LEFT zámerne: variant bez záznamu vo feede NESMIE zo zoznamu vypadnúť —
    // majiteľ overuje presne tie riadky, ktoré by sa prepli, takže skrytý
    // riadok by znamenal prepnutie bez kontroly (trieda chyby z issue 219).
    .leftJoin(shopProductUrl, eq(shopProductUrl.code, variants.code))
    .where(
      and(
        // issue 526: kandidátom je vypredaný (`out_of_stock`) ALEBO
        // predobjednávkový (`sellable` + text „Predobjednávka") variant. Kotva
        // `state='sellable'` zaručuje, že jednotlivo vypnutý predobjednávkový
        // variant (už `discontinued`, `availability.ts` kontroluje vypnutie
        // PRED textom) sa nikdy nezapne; `product_visibility='visible'` filter
        // (`restockEligible`) vylúči `detailOnly`. Idempotencia: vypredaný po
        // zápise zásoby → `sellable`; predobjednávkovému restock vyprázdni pole s
        // predobjednávkou → LIKE nesedí (viď vyššie). Feed-guard
        // (`soldOutRestockBranch`, issue 226) sa aplikuje IBA na vypredanú
        // vetvu — pre predobjednávku je feed „in stock" zhoda, nie rozpor (viď
        // `feedNotInStock` vyššie).
        or(switchOnBranch(column), preorderBranch),
        restockEligible(now),
      ),
    )
    // Stabilné poradie: najstaršie potvrdenie prvé, potom podľa kódu — pri
    // strope tak nikdy nezostane ten istý variant navždy „na chvoste".
    .orderBy(asc(supplierStock.confirmedAt), asc(variants.code));

  const seen = new Set<string>();
  const unique: RestockCandidate[] = [];
  for (const row of rows) {
    if (seen.has(row.variantCode)) continue;
    if (row.confirmedAt === null) continue;
    seen.add(row.variantCode);
    unique.push({ ...row, confirmedAt: row.confirmedAt });
  }
  return unique;
}

export async function selectRestockCandidates(
  db: Database,
  now: Date,
  column: StateStockColumn | null,
  limit = MAX_PER_RUN,
): Promise<RestockCandidates> {
  const unique = await allRestockCandidates(db, now, column);
  return {
    picked: unique.slice(0, limit),
    overLimit: Math.max(0, unique.length - limit),
  };
}

/**
 * Overovací zoznam pre majiteľa (issue 217) — presne tí istí kandidáti, ktorých
 * by prepli nasledujúce behy, len bez stropu a po stránkach.
 *
 * Zámerne stavia na tej istej `allRestockCandidates`, nie na vlastnej kópii
 * podmienok: zoznam, podľa ktorého sa človek rozhoduje, sa nesmie rozísť s tým,
 * čo automatizácia naozaj urobí.
 */
export async function listRestockWaiting(
  db: Database,
  now: Date,
  options: { readonly limit: number; readonly offset: number; readonly supplier?: string },
  column: StateStockColumn | null,
): Promise<RestockWaitingPage> {
  const unique = await allRestockCandidates(db, now, column);

  const counts = new Map<string, number>();
  for (const row of unique) {
    const name = row.supplier ?? NO_SUPPLIER_LABEL;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const suppliers = [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "sk"));

  const filtered =
    options.supplier === undefined
      ? unique
      : unique.filter((row) => (row.supplier ?? NO_SUPPLIER_LABEL) === options.supplier);

  return {
    total: filtered.length,
    rows: filtered.slice(options.offset, options.offset + options.limit),
    suppliers,
  };
}

export interface RestockEventWithLink {
  readonly id: string;
  readonly at: Date;
  readonly variantCode: string;
  readonly pairCode: string | null;
  readonly productName: string;
  readonly supplier: string | null;
  readonly supplierLink: string;
  readonly supplierAvailabilityText: string;
  readonly supplierPrice: string | null;
  readonly confirmedAt: Date;
  /**
   * Priama adresa detailu NÁŠHO produktu z feedu pre porovnávače (issue 329),
   * alebo `null`, keď kód vo feede nie je (rovnaký LEFT JOIN dôvod ako
   * `RestockCandidate.ourUrl` vyššie — chýbajúci riadok nesmie históriu
   * prepnutí zahodiť).
   */
  readonly ourUrl: string | null;
}

/**
 * História UŽ vykonaných prepnutí (issue 213), teraz aj s odkazom na náš
 * produkt (issue 329) — majiteľ tak vie jedným klikom overiť, či konkrétne
 * prepnutie naozaj sedí, nielen dostať sa k stránke dodávateľa.
 */
export async function listRestockEvents(db: Database, limit: number): Promise<readonly RestockEventWithLink[]> {
  return db
    .select({
      id: restockEvents.id,
      at: restockEvents.at,
      variantCode: restockEvents.variantCode,
      pairCode: restockEvents.pairCode,
      productName: restockEvents.productName,
      supplier: restockEvents.supplier,
      supplierLink: restockEvents.supplierLink,
      supplierAvailabilityText: restockEvents.supplierAvailabilityText,
      supplierPrice: restockEvents.supplierPrice,
      confirmedAt: restockEvents.confirmedAt,
      ourUrl: shopProductUrl.url,
    })
    .from(restockEvents)
    .leftJoin(shopProductUrl, eq(shopProductUrl.code, restockEvents.variantCode))
    .orderBy(desc(restockEvents.at))
    .limit(limit);
}
