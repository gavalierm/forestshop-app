// Beh automatizácie "Vypredané → Skladom" (issue 213).
//
// Toto je jediná automatizácia v appke, ktorá sama od seba ZAPISUJE do
// e-shopu. Preto: vlastný Štart/Stop prepínač, strop na počet prepnutí,
// advisory zámok proti dvom súbežným behom a záznam o KAŽDOM prepnutí.

import { eq, inArray } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { restockEvents, restockSettings, variants } from "../../db/schema.js";
import type { ShoptetImportConfig } from "../shoptet-writeback/config.js";
import { buildRestockCsv } from "../shoptet-writeback/csv.js";
import { runShoptetImportIsolated } from "../shoptet-writeback/playwright-import.js";
import { availabilityWrite } from "../shop-availability/states.js";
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
    }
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

  // Kanonický riadok „predáva sa" (`shop-availability/states.ts`): zásoba
  // 999999 + Skladom / Momentálne vypredané. Obchod je od 3. 12. 2026 riadený
  // zásobou — bez zásoby > 0 sa produkt kúpiť nedá, takže pravidlo issue 219
  // („zásoba sa nezapisuje") je historické. Nič iné sa nezapisuje.
  const selling = availabilityWrite("selling");
  const csv = buildRestockCsv(
    picked.map((candidate) => ({ code: candidate.variantCode, pairCode: candidate.pairCode ?? "", ...selling })),
  );

  const outcome = await importToShoptet({ config, csv, expectedRows: picked.length });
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
  return {
    status: "ok",
    switched: picked.length,
    overLimit,
    codes: picked.map((candidate) => candidate.variantCode),
  };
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
