// Beh automatizácie "Vypredané → Skladom" (issue 213).
//
// Toto je jediná automatizácia v appke, ktorá sama od seba ZAPISUJE do
// e-shopu. Preto: vlastný Štart/Stop prepínač, strop na počet prepnutí,
// advisory zámok proti dvom súbežným behom a záznam o KAŽDOM prepnutí.

import { eq, inArray } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { restockEvents, restockSettings, variants } from "../../db/schema.js";
import { log } from "../../logger.js";
import { PREORDER_MARKERS } from "../catalog/availability.js";
import type { ShoptetImportConfig } from "../shoptet-writeback/config.js";
import { buildClearAvailabilityCsv, buildRestockCsv } from "../shoptet-writeback/csv.js";
import { runShoptetImportIsolated } from "../shoptet-writeback/playwright-import.js";
import { resolveStateStockColumn } from "../shoptet-writeback/supplier-warehouse.js";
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
import { selectRestockCandidates, type RestockCandidate } from "./queries.js";

export type RestockRunResult =
  | { readonly status: "nothing_to_do"; readonly overLimit: 0 }
  | {
      readonly status: "ok";
      readonly switched: number;
      readonly overLimit: number;
      readonly codes: readonly string[];
      /** Zapnuté veľkosti s iným ručným textom dostupnosti — appka ho nemení,
       * iba ohlási (rozhodnutie majiteľa 7. 12. 2026). */
      readonly customAvailabilityTextCodes: readonly string[];
      /** Zlyhané vyprázdnenie (starý text Skladom / Momentálne vypredané,
       * predobjednávka) — zapnutie platí; predobjednávkový variant ostáva
       * kandidátom a ďalší beh vyprázdnenie zopakuje. */
      readonly warnings: readonly string[];
    }
  // E-shop má viac skladov a sklad dodávateľov nie je istý (`resolveStateStockColumn`)
  // — nič sa nenahralo; `runObservedRestock` beh zapíše do `job_run` ako zlyhanie.
  | { readonly status: "stopped"; readonly reason: string }
  | {
      readonly status: "failed";
      readonly attempted: number;
      readonly overLimit: number;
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

// issue 413: exportované pre `startRunNow` (`modules/scheduler/run-now.ts`),
// rovnaký dôvod ako `posta-uncollected/run.ts`'s `runPostaUncollectedLocked`.
export async function runRestockLocked(options: RunRestockOptions): Promise<RestockRunResult> {
  const { db, now, config } = options;
  const importToShoptet = options.importToShoptet ?? runShoptetImportIsolated;
  const limit = options.limit ?? MAX_PER_RUN;

  const { picked, overLimit } = await selectRestockCandidates(db, now, limit);
  if (picked.length === 0) return { status: "nothing_to_do", overLimit: 0 };

  // Dva sklady: zásoba ide do toho istého stĺpca ako pri stavovom zápise —
  // `stock` pri jednom sklade, `stock:<sklad dodávateľov>` pri viacerých (starý
  // `stock` by Shoptet zapísal do predvoleného skladu = predajne). Keď sklad
  // nie je istý, nenahrá sa nič a beh vráti dôvod.
  const stockColumn = await resolveStateStockColumn(db, now);
  if (!stockColumn.ok) return { status: "stopped", reason: stockColumn.reason };

  // Kanonický riadok „predáva sa" (`shop-availability/states.ts`): IBA zásoba
  // 999999. Obchod je od 3. 12. 2026 riadený zásobou — bez zásoby > 0 sa
  // produkt kúpiť nedá, takže pravidlo issue 219 („zásoba sa nezapisuje") je
  // historické. Texty dostupnosti sa nezapisujú (rozhodnutie majiteľa
  // 7. 12. 2026: prázdne pole = predvolený text obchodu); starý výslovný
  // „Skladom" / „Momentálne vypredané" a pri predobjednávkovej vetve text
  // predobjednávky vyprázdni `clearLegacyAvailabilityTexts` až po potvrdenom
  // zápise. Nič iné sa nezapisuje.
  const selling = availabilityWrite("selling");
  const csv = buildRestockCsv(
    picked.map((candidate) => ({ code: candidate.variantCode, pairCode: candidate.pairCode ?? "", stock: selling.stock })),
    stockColumn.column,
  );

  const outcome = await importToShoptet({ config, csv, expectedRows: picked.length, applyEmptyValues: false });
  if (!outcome.ok) {
    // Nezapisuje sa ŽIADNY záznam o prepnutí — import je všetko-alebo-nič,
    // takže tvrdiť, že sa niečo preplo, by bola lož. Kandidáti ostávajú
    // kandidátmi a ďalší beh to skúsi znova.
    return {
      status: "failed",
      attempted: picked.length,
      overLimit,
      errorDetail: outcome.errorDetail ?? "Import do Shoptetu zlyhal bez bližšieho popisu.",
    };
  }

  // Okamih POTVRDENÉHO zápisu (nie `now` začiatku behu — medzi ním a
  // potvrdením je výber, prihlásenie a import do Shoptetu, pri reťazenom behu
  // aj čakanie). Katalógový import podľa neho rozozná, či jeho export zápis už
  // vidí (`findStockDrops` v `restock/manual-off.ts`), preto skutočný čas.
  const writtenAt = new Date();
  await db.transaction(async (tx) => {
    await recordEvents(tx, writtenAt, picked);
    // Zásoba zapísaná do Shoptetu aj v našej DB (`state` ostáva na katalógovom
    // importe): keď niekto veľkosť hneď po prepnutí ručne vypne (zásoba 0),
    // ďalší import uvidí POKLES zásoby a označí ju ako ručne vypnutú
    // (`restock/manual-off.ts`) — bez toho by v DB ostala stará nula a pokles
    // by sa nezachytil, takže by ju restock znova zapol. V jednej transakcii so
    // záznamom prepnutia: import, ktorý vidí 999999, vidí aj `restock_event`.
    await tx
      .update(variants)
      .set({ stock: selling.stock })
      .where(inArray(variants.code, picked.map((candidate) => candidate.variantCode)));
  });
  const { customAvailabilityTextCodes, warnings } = await clearLegacyAvailabilityTexts(db, config, importToShoptet, picked);
  return {
    status: "ok",
    switched: picked.length,
    overLimit,
    codes: picked.map((candidate) => candidate.variantCode),
    customAvailabilityTextCodes,
    warnings,
  };
}

/**
 * Rozhodnutie majiteľa 7. 12. 2026: výslovný text „Skladom" / „Momentálne
 * vypredané" v poli riadka prepisuje predvolený text obchodu — je to starý
 * tvar zápisu appky a pri zapnutí riadka sa vyprázdni (`availabilityTextCleanup`
 * nad uloženými textami z posledného importu). Každé pole ide samostatným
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
async function clearLegacyAvailabilityTexts(
  db: Database,
  config: ShoptetImportConfig,
  importToShoptet: typeof runShoptetImportIsolated,
  picked: readonly RestockCandidate[],
): Promise<{ readonly customAvailabilityTextCodes: readonly string[]; readonly warnings: readonly string[] }> {
  const codes = picked.map((candidate) => candidate.variantCode);
  const stored = await db
    .select({ code: variants.code, availabilityInStockText: variants.availabilityInStockText, availabilityOutOfStockText: variants.availabilityOutOfStockText })
    .from(variants)
    .where(inArray(variants.code, codes));
  const byCode = new Map(stored.map((row) => [row.code, row]));
  const cleanups = picked.flatMap((candidate) => {
    const texts = byCode.get(candidate.variantCode);
    return texts === undefined ? [] : [{ code: candidate.variantCode, cleanup: restockTextCleanup(texts, candidate.reason === "preorder") }];
  });
  const customAvailabilityTextCodes = cleanups.filter((c) => c.cleanup.custom.length > 0).map((c) => c.code);
  if (customAvailabilityTextCodes.length > 0) {
    log.warn(
      { customAvailabilityTextCodes },
      "Vypredané → Skladom: zapnutá veľkosť má iný ručný text dostupnosti (nie Skladom / Momentálne vypredané) — text ostáva bez zmeny, posúď ho v Shoptete",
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
    log.warn({ warnings }, "Vypredané → Skladom: zapnutie platí, ale vyprázdnenie starého textu dostupnosti zlyhalo — vyprázdni sa pri ďalšom zápise riadka");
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
export async function isRestockEnabled(db: Database): Promise<boolean> {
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
 * `availabilityTextCleanup("selling")` a navyše pri predobjednávkovom
 * kandidátovi vyprázdniť KAŽDÉ pole s predobjednávkovým textom (nie je to
 * „iný ručný text", ktorý sa iba ohlási — `clearLegacyAvailabilityTexts`).
 */
function restockTextCleanup(texts: StoredAvailabilityTexts, preorder: boolean): AvailabilityTextCleanup {
  const base = availabilityTextCleanup("selling", texts);
  if (!preorder) return base;
  const preorderFields = AVAILABILITY_FIELDS.filter((field) =>
    isPreorderText(field === "availabilityInStock" ? texts.availabilityInStockText : texts.availabilityOutOfStockText),
  );
  return {
    clear: AVAILABILITY_FIELDS.filter((field) => base.clear.includes(field) || preorderFields.includes(field)),
    custom: base.custom.filter((field) => !preorderFields.includes(field)),
  };
}
