// Beh automatizácie "Vypredané → Skladom" (issue 213). Od 16. 12. 2026 je to
// automatika po veľkostiach: pri viacerých skladoch zapína (1000) aj vypína
// (0) sklad dodávateľov podľa webu dodávateľa (`switch-off.ts`); pri jednom
// sklade iba zapína (999999).
//
// Toto je jediná automatizácia v appke, ktorá sama od seba ZAPISUJE do
// e-shopu. Preto: vlastný Štart/Stop prepínač, spoločný strop na počet
// zápisov (zapnutie aj vypnutie), advisory zámok proti dvom súbežným behom a
// záznam o KAŽDOM prepnutí.

import { eq, inArray } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { restockEvents, restockSettings, variants } from "../../db/schema.js";
import { log } from "../../logger.js";
import { PREORDER_MARKERS } from "../catalog/availability.js";
import type { ShoptetImportConfig } from "../shoptet-writeback/config.js";
import { buildClearAvailabilityCsv, buildRestockCsv } from "../shoptet-writeback/csv.js";
import { runShoptetImportIsolated } from "../shoptet-writeback/playwright-import.js";
import { recordWrittenStock, resolveStateStockColumn, withStockWriteLock } from "../shoptet-writeback/supplier-warehouse.js";
import {
  AVAILABILITY_FIELDS,
  availabilityTextCleanup,
  availabilityWrite,
  type AvailabilityTextCleanup,
  type StoredAvailabilityTexts,
} from "../shop-availability/states.js";
import {
  MAX_PER_RUN,
  RESTOCK_RUN_LOCK_KEY,
  RESTOCK_SETTINGS_ID,
} from "./constants.js";
import { isManualOffBaselineDone } from "./manual-off.js";
import { automatedCodes, selectRestockCandidates, type RestockCandidate } from "./queries.js";
import { raiseMarkedSupplierHasCards, selectSwitchOffCandidates } from "./switch-off.js";

export type RestockRunResult =
  | { readonly status: "nothing_to_do"; readonly overLimit: 0 }
  | {
      readonly status: "ok";
      readonly switched: number;
      /** Veľkosti na zapnutie nad strop behu (čakajú na ďalší beh). */
      readonly overLimit: number;
      readonly codes: readonly string[];
      /** Vypnuté veľkosti (0 v sklade dodávateľov, len pri viacerých skladoch). */
      readonly switchedOff: number;
      readonly offCodes: readonly string[];
      /** Veľkosti na vypnutie nad strop behu (strop je spoločný, zapínanie má prednosť). */
      readonly offOverLimit: number;
      /** Zapnuté aj vypnuté veľkosti s iným ručným textom dostupnosti — appka
       * ho nemení, iba ohlási (rozhodnutie majiteľa 7. 12. 2026). */
      readonly customAvailabilityTextCodes: readonly string[];
      /** Zlyhané vyprázdnenie (starý text Skladom / Momentálne vypredané,
       * predobjednávka) — zápis zásoby platí; predobjednávkový variant ostáva
       * kandidátom a ďalší beh vyprázdnenie zopakuje. */
      readonly warnings: readonly string[];
    }
  // E-shop má viac skladov a sklad dodávateľov nie je istý (`resolveStateStockColumn`),
  // alebo východisko ručných vypnutí pri viacerých skladoch ešte neprebehlo
  // — nič sa nenahralo; `runObservedRestock` beh zapíše do `job_run` ako zlyhanie.
  | { readonly status: "stopped"; readonly reason: string }
  | {
      readonly status: "failed";
      readonly attempted: number;
      readonly overLimit: number;
      readonly offOverLimit: number;
      readonly errorDetail: string;
    };

export interface RunRestockOptions {
  readonly db: Database;
  readonly now: Date;
  readonly config: ShoptetImportConfig;
  /** Iba pre testy — nahradí skutočný Playwright zápis do Shoptetu. */
  readonly importToShoptet?: typeof runShoptetImportIsolated;
  readonly limit?: number;
}

export async function runRestock(options: RunRestockOptions): Promise<RestockRunResult> {
  const { db } = options;
  const lockClient = await db.$client.connect();
  try {
    await lockClient.query("select pg_advisory_lock($1)", [RESTOCK_RUN_LOCK_KEY]);
    return await runRestockLocked(options);
  } finally {
    await lockClient.query("select pg_advisory_unlock($1)", [RESTOCK_RUN_LOCK_KEY]);
    lockClient.release();
  }
}

const BASELINE_PENDING =
  "Automatika nebeží: čaká sa na prvý import po zapnutí automatiky. Pri ňom si appka zapamätá veľkosti, ktoré sú teraz vypnuté, a tie potom nezapne.";
const WAREHOUSE_BASELINE_PENDING =
  "Automatika pri viacerých skladoch nebeží, kým appka nespraví východisko ručných vypnutí: sklad dodávateľov musí byť nastavený a vyplnený (1000 pri predávaných veľkostiach, 0 pri vypnutých) a import zoznamu produktov ho musí prečítať. Pozri kartu „Sklad dodávateľov je prázdny“ v Upozorneniach.";

// issue 413: exportované pre `startRunNow` (`modules/scheduler/run-now.ts`),
// rovnaký dôvod ako `posta-uncollected/run.ts`'s `runPostaUncollectedLocked`.
// Celý beh (výber, nahranie, zápis do DB, vyprázdnenie textov) drží spoločný
// zámok zápisu zásoby so stavovým zápisom (`withStockWriteLock`).
export async function runRestockLocked(options: RunRestockOptions): Promise<RestockRunResult> {
  return withStockWriteLock(options.db, () => runRestockWriteLocked(options));
}

async function runRestockWriteLocked(options: RunRestockOptions): Promise<RestockRunResult> {
  const { db, now, config } = options;
  const importToShoptet = options.importToShoptet ?? runShoptetImportIsolated;
  const limit = options.limit ?? MAX_PER_RUN;

  // Dva sklady: zásoba ide do toho istého stĺpca ako pri stavovom zápise —
  // `stock` pri jednom sklade, `stock:<sklad dodávateľov>` pri viacerých (starý
  // `stock` by Shoptet zapísal do predvoleného skladu = predajne). Keď sklad
  // nie je istý, nenahrá sa nič a beh vráti dôvod (ak by bolo čo zapnúť podľa
  // jedného skladu, ako doteraz).
  const stockColumn = await resolveStateStockColumn(db, now);
  const column = stockColumn.ok ? stockColumn.column : "stock";
  // Bez východiska ručných vypnutí (`restock/manual-off.ts`, prvý import po
  // zapnutí automatiky) by automatika zapla veľkosti vypnuté pred jej zapnutím
  // (viac skladov: pred pridaním skladu) — nebeží vôbec a nič nezapíše.
  if (stockColumn.ok) {
    const singleWarehouse = stockColumn.column === "stock";
    if (!(await isManualOffBaselineDone(db, singleWarehouse ? "total" : "warehouse"))) {
      return { status: "stopped", reason: singleWarehouse ? BASELINE_PENDING : WAREHOUSE_BASELINE_PENDING };
    }
  }

  // Ručná značka má prednosť: veľkosti a produkty so značkou, ktoré dodávateľ
  // znova má, automatika nezapne a ukáže ich v Upozorneniach.
  const markCards = await raiseMarkedSupplierHasCards(db, now);
  if (markCards.sizes.length > 0 || markCards.products.length > 0) {
    log.info({ sizes: markCards.sizes, products: markCards.products }, "automatika: dodávateľ má veľkosti s ručnou značkou — nezapína ich, karta v Upozorneniach");
  }

  // Jeden spoločný strop na beh (`limit`, rozhodnutie majiteľa 3. 8. 2026):
  // prednosť má zapínanie, vypínanie dostane zvyšok. Počty nad strop sú vo
  // výsledku behu (`overLimit`, `offOverLimit`).
  const selected = await selectRestockCandidates(db, now, column, limit);
  const { overLimit } = selected;
  const onCodes = new Set(selected.picked.map((candidate) => candidate.variantCode));
  const off = stockColumn.ok
    ? await selectSwitchOffCandidates(db, now, stockColumn.column, Math.max(0, limit - selected.picked.length))
    : { picked: [], overLimit: 0 };
  const offOverLimit = off.overLimit;
  const offSelected = off.picked.filter((candidate) => !onCodes.has(candidate.variantCode));
  if (selected.picked.length === 0 && offSelected.length === 0) return { status: "nothing_to_do", overLimit: 0 };
  if (!stockColumn.ok) return { status: "stopped", reason: stockColumn.reason };

  // Tesne pred nahraním znova vyradiť veľkosti, ktoré medzitým dostali ručnú
  // značku (tlačidlo „Dodávateľ nemá") alebo rozhodnutie Párovania „Dodávateľ
  // nemá skladom" / „Predaj skončil" — tlačidlá zámok zápisu nedržia.
  const stillAutomated = await automatedCodes(db, [...selected.picked, ...offSelected].map((candidate) => candidate.variantCode));
  const picked = selected.picked.filter((candidate) => stillAutomated.has(candidate.variantCode));
  const offPicked = offSelected.filter((candidate) => stillAutomated.has(candidate.variantCode));
  if (picked.length === 0 && offPicked.length === 0) return { status: "nothing_to_do", overLimit: 0 };

  // Kanonický riadok „predáva sa" (`shop-availability/states.ts`): IBA zásoba
  // (999999 pri jednom sklade, 1000 v sklade dodávateľov pri viacerých) a pri
  // vypínaní 0. Obchod je od 3. 12. 2026 riadený zásobou — bez zásoby > 0 sa
  // produkt kúpiť nedá, takže pravidlo issue 219 („zásoba sa nezapisuje") je
  // historické. Texty dostupnosti sa nezapisujú (rozhodnutie majiteľa
  // 7. 12. 2026: prázdne pole = predvolený text obchodu); starý výslovný
  // „Skladom" / „Momentálne vypredané" a pri predobjednávkovej vetve text
  // predobjednávky vyprázdni `clearLegacyAvailabilityTexts` až po potvrdenom
  // zápise. Nič iné sa nezapisuje.
  const selling = availabilityWrite("selling", stockColumn.column);
  const soldOut = availabilityWrite("sold_out");
  const csv = buildRestockCsv(
    [
      ...picked.map((candidate) => ({ code: candidate.variantCode, pairCode: candidate.pairCode ?? "", stock: selling.stock })),
      ...offPicked.map((candidate) => ({ code: candidate.variantCode, pairCode: candidate.pairCode ?? "", stock: soldOut.stock })),
    ],
    stockColumn.column,
  );

  const attempted = picked.length + offPicked.length;
  const outcome = await importToShoptet({ config, csv, expectedRows: attempted, applyEmptyValues: false });
  if (!outcome.ok) {
    // Nezapisuje sa ŽIADNY záznam o prepnutí — import je všetko-alebo-nič,
    // takže tvrdiť, že sa niečo preplo, by bola lož. Kandidáti ostávajú
    // kandidátmi a ďalší beh to skúsi znova.
    return {
      status: "failed",
      attempted,
      overLimit,
      offOverLimit,
      errorDetail: outcome.errorDetail ?? "Import do Shoptetu zlyhal bez bližšieho popisu.",
    };
  }

  // Okamih POTVRDENÉHO zápisu (nie `now` začiatku behu — medzi ním a
  // potvrdením je výber, prihlásenie a import do Shoptetu, pri reťazenom behu
  // aj čakanie). Katalógový import podľa neho rozozná, či jeho export zápis už
  // vidí (`findStockChanges` v `restock/manual-off.ts`), preto skutočný čas.
  const writtenAt = new Date();
  await db.transaction(async (tx) => {
    if (picked.length > 0) await recordEvents(tx, writtenAt, picked);
    // Zásoba zapísaná do Shoptetu aj v našej DB (`state` ostáva na katalógovom
    // importe; `recordWrittenStock` — pri viacerých skladoch sklad dodávateľov a
    // súčet): keď niekto veľkosť hneď po prepnutí ručne vypne, ďalší import
    // uvidí POKLES a označí ju ako ručne vypnutú (`restock/manual-off.ts`) — bez
    // toho by v DB ostala stará nula a pokles by sa nezachytil, takže by ju
    // restock znova zapol. Vypnutie (0) si variant pamätá, aby ho import
    // nezamenil za ručné vypnutie. V jednej transakcii so záznamom prepnutia.
    await recordWrittenStock(tx, picked.map((candidate) => candidate.variantCode), selling.stock, stockColumn.column, writtenAt);
    await recordWrittenStock(tx, offPicked.map((candidate) => candidate.variantCode), soldOut.stock, stockColumn.column, writtenAt);
  });
  if (offPicked.length > 0) {
    log.info({ offCodes: offPicked.map((candidate) => candidate.variantCode), offOverLimit }, "automatika: dodávateľ veľkosti nemá — 0 v sklade dodávateľov");
  }
  const { customAvailabilityTextCodes, warnings } = await clearLegacyAvailabilityTexts(db, config, importToShoptet, [
    ...picked.map((candidate) => ({ code: candidate.variantCode, state: "selling" as const, preorder: candidate.reason === "preorder" })),
    ...offPicked.map((candidate) => ({ code: candidate.variantCode, state: "sold_out" as const, preorder: false })),
  ]);
  return {
    status: "ok",
    switched: picked.length,
    overLimit,
    codes: picked.map((candidate) => candidate.variantCode),
    switchedOff: offPicked.length,
    offCodes: offPicked.map((candidate) => candidate.variantCode),
    offOverLimit,
    customAvailabilityTextCodes,
    warnings,
  };
}

/**
 * Rozhodnutie majiteľa 7. 12. 2026: výslovný text „Skladom" / „Momentálne
 * vypredané" v poli riadka prepisuje predvolený text obchodu — je to starý
 * tvar zápisu appky a pri KAŽDOM zápise riadka (zapnutie aj vypnutie, recenzia
 * 16. 12. 2026) sa vyprázdni (`availabilityTextCleanup` nad uloženými textami
 * z posledného importu). Pri vypnutí je to dôležité: starý restock zapisoval
 * `availabilityOutOfStock` „Skladom", takže vypnutá veľkosť by inak ukazovala
 * „Skladom", hoci sa kúpiť nedá. Každé pole ide samostatným
 * importom `code;<pole>` s voľbou „aplikovať prázdne hodnoty"
 * (`buildClearAvailabilityCsv`); pole bez riadkov sa vynechá. Iný ručný text
 * (napr. „Do 3 dní") ostáva a ohlási sa.
 *
 * Predobjednávková vetva (issue 526, `reason` "preorder"): jej účel je
 * prepnúť predobjednávku na „predáva sa", ktorý je po rozhodnutí majiteľa
 * 7. 12. 2026 zásoba 999999 a PRÁZDNE polia (predtým prepis na „Skladom").
 * Pole s predobjednávkovým textom (`PREORDER_MARKERS`, v ktoromkoľvek z dvoch
 * polí) sa preto vyprázdni tým istým importom — inak by variant ostal
 * kandidátom a restock ho vyberal pri každom behu (`restock/queries.ts`).
 *
 * Beží AŽ po potvrdenom hlavnom importe a zázname prepnutia a jeho zlyhanie
 * (mäkké aj výnimka) zapnutie NEZRUŠÍ: predaj je dôležitejší a starý výslovný
 * text je rovnaký ako predvolený, zákazník vidí to isté. Zlyhanie sa zaloguje
 * a vráti ako varovanie vo výsledku behu. Starý text sa vyprázdni pri ďalšom
 * zápise riadka; predobjednávkový variant ostáva kandidátom, takže ďalší beh
 * vyprázdnenie zopakuje (idempotentné). Po výnimke (prihlásenie, blok
 * Shoptetu) sa ďalšie pole neskúša, aby nepribúdali požiadavky na e-shop.
 */
interface WrittenRow {
  readonly code: string;
  readonly state: "selling" | "sold_out";
  /** Kandidát predobjednávkovej vetvy — vyprázdni sa aj predobjednávkový text. */
  readonly preorder: boolean;
}

async function clearLegacyAvailabilityTexts(
  db: Database,
  config: ShoptetImportConfig,
  importToShoptet: typeof runShoptetImportIsolated,
  written: readonly WrittenRow[],
): Promise<{ readonly customAvailabilityTextCodes: readonly string[]; readonly warnings: readonly string[] }> {
  const codes = written.map((row) => row.code);
  if (codes.length === 0) return { customAvailabilityTextCodes: [], warnings: [] };
  const stored = await db
    .select({ code: variants.code, availabilityInStockText: variants.availabilityInStockText, availabilityOutOfStockText: variants.availabilityOutOfStockText })
    .from(variants)
    .where(inArray(variants.code, codes));
  const byCode = new Map(stored.map((row) => [row.code, row]));
  const cleanups = written.flatMap((row) => {
    const texts = byCode.get(row.code);
    return texts === undefined ? [] : [{ code: row.code, cleanup: restockTextCleanup(texts, row.state, row.preorder) }];
  });
  const customAvailabilityTextCodes = cleanups.filter((c) => c.cleanup.custom.length > 0).map((c) => c.code);
  if (customAvailabilityTextCodes.length > 0) {
    log.warn(
      { customAvailabilityTextCodes },
      "Vypredané → Skladom: zapísaná veľkosť má iný ručný text dostupnosti (nie Skladom / Momentálne vypredané) — text ostáva bez zmeny, posúď ho v Shoptete",
    );
  }

  const warnings: string[] = [];
  for (const field of AVAILABILITY_FIELDS) {
    const clear = cleanups.filter((c) => c.cleanup.clear.includes(field)).map((c) => c.code);
    if (clear.length === 0) continue;
    try {
      const csv = buildClearAvailabilityCsv(field, clear.map((code) => ({ code, [field]: "" })));
      const outcome = await importToShoptet({ config, csv, expectedRows: clear.length, applyEmptyValues: true });
      if (!outcome.ok) warnings.push(`Vyprázdnenie ${field} zlyhalo (${clear.join(", ")}): ${outcome.errorDetail ?? "bez bližšieho popisu"}`);
    } catch (error) {
      warnings.push(`Vyprázdnenie ${field} zlyhalo (${clear.join(", ")}): ${error instanceof Error ? error.message : String(error)}`);
      break;
    }
  }
  if (warnings.length > 0) {
    log.warn({ warnings }, "Vypredané → Skladom: zápis zásoby platí, ale vyprázdnenie starého textu dostupnosti zlyhalo — vyprázdni sa pri ďalšom zápise riadka");
  }
  return { customAvailabilityTextCodes, warnings };
}

async function recordEvents(db: Pick<Database, "insert">, writtenAt: Date, picked: readonly RestockCandidate[]): Promise<void> {
  await db.insert(restockEvents).values(
    picked.map((candidate) => ({
      at: writtenAt,
      variantCode: candidate.variantCode,
      pairCode: candidate.pairCode,
      productName: candidate.productName,
      supplier: candidate.supplier,
      supplierLink: candidate.supplierLink,
      supplierAvailabilityText: candidate.supplierAvailabilityText,
      supplierPrice: candidate.supplierPrice,
      confirmedAt: candidate.confirmedAt,
    })),
  );
}

/** `true` len keď riadok existuje A `enabled = true` — chýbajúci riadok sa
 * berie ako VYPNUTÉ, nikdy ako zapnuté (rovnaká fail-closed disciplína ako
 * `posta-uncollected/settings.ts`: chýbajúci dôkaz nikdy neznamená „zapisuj
 * do e-shopu"). */
export async function isRestockEnabled(db: Pick<Database, "select">): Promise<boolean> {
  const [row] = await db
    .select({ enabled: restockSettings.enabled })
    .from(restockSettings)
    .where(eq(restockSettings.id, RESTOCK_SETTINGS_ID));
  return row?.enabled ?? false;
}

export async function setRestockEnabled(db: Database, enabled: boolean, now: Date): Promise<void> {
  await db
    .insert(restockSettings)
    .values({ id: RESTOCK_SETTINGS_ID, enabled, updatedAt: now })
    .onConflictDoUpdate({ target: restockSettings.id, set: { enabled, updatedAt: now } });
}

function isPreorderText(text: string): boolean {
  const lower = text.toLowerCase();
  return PREORDER_MARKERS.some((marker) => lower.includes(marker));
}

/**
 * `availabilityTextCleanup` zapisovaného stavu a navyše pri predobjednávkovom
 * kandidátovi vyprázdniť KAŽDÉ pole s predobjednávkovým textom (nie je to
 * „iný ručný text", ktorý sa iba ohlási — `clearLegacyAvailabilityTexts`).
 */
function restockTextCleanup(texts: StoredAvailabilityTexts, state: WrittenRow["state"], preorder: boolean): AvailabilityTextCleanup {
  const base = availabilityTextCleanup(state, texts);
  if (!preorder) return base;
  const preorderFields = AVAILABILITY_FIELDS.filter((field) =>
    isPreorderText(field === "availabilityInStock" ? texts.availabilityInStockText : texts.availabilityOutOfStockText),
  );
  return {
    clear: AVAILABILITY_FIELDS.filter((field) => base.clear.includes(field) || preorderFields.includes(field)),
    custom: base.custom.filter((field) => !preorderFields.includes(field)),
  };
}
