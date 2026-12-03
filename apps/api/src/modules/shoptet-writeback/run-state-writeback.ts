import type { Database } from "../../db/client.js";
import { buildStatesCsv, dedupeStateRowsByCode, groupStateRowsByColumns } from "./csv.js";
import type { ShoptetImportConfig } from "./config.js";
import { markStateSynced } from "./mark-state-synced.js";
import { runShoptetImportIsolated, type ShoptetImportOutcome } from "./playwright-import.js";
import { selectChangedStateDecisions } from "./select-states.js";

export type StateWritebackRunResult =
  | { readonly status: "nothing_changed" }
  | { readonly status: "ok"; readonly productCount: number; readonly rowCount: number }
  | {
      readonly status: "failed";
      readonly productCount: number;
      readonly rowCount: number;
      readonly processed: number | null;
      readonly failed: number | null;
      readonly errorDetail: string | null;
    };

/**
 * issue 387 E7 — DRUHÝ, SAMOSTATNÝ writeback beh (mirror `runShoptetWriteback`,
 * run-writeback.ts): vyber terminálne rozhodnutia (unavailable/discontinued)
 * bez čerstvého stavového syncu → postav stavový CSV → nahraj cez Playwright
 * (ŽIADEN nový Playwright kód — ten istý `runShoptetImportIsolated`, teda
 * aj tá istá `ensureSafeSettings` read-back kontrola) → LEN po POTVRDENOM
 * úspechu označ dané produkty ako stavovo synchronizované. Pri chybe/
 * nejednoznačnom výsledku sa `stateSyncedAt` NIKDY nezmení — nasledujúci
 * beh (`shoptetWritebackJob`, cez `run-writeback-sequence.ts`) tie isté
 * produkty pošle znova.
 *
 * Review nález (rovnaký ako `run-writeback.ts`): `runShoptetImportIsolated`
 * VYHADZUJE na tvrdom zlyhaní (nie len `{ok:false}`) — `try`/`catch` nižšie
 * to premieňa na normálny `{status:"failed"}` výsledok, aby výnimka NIKDY
 * neprešla do `run-writeback-sequence.ts` a nezastavila (v opačnom poradí
 * volania) linkový podbeh.
 *
 * Riadky s rôznou sadou stĺpcov (vypredané / ukončené s `productVisibility` /
 * ukončené bez neho, `csv.ts`) idú ako SAMOSTATNÉ importy — jeden súbor má
 * jednu hlavičku a prázdna bunka by v Shoptete hodnotu vymazala. Všetky
 * riadky jedného produktu sú vždy v jednej skupine, takže `stateSyncedAt` sa
 * označuje po skupinách hneď po jej potvrdenom úspechu. Mäkké zlyhanie
 * (`{ok:false}`, Log ukázal chybu) skupinu len neoznačí a pokračuje ďalšou —
 * otrávená skupina tak neblokuje ostatné (issue 465); tvrdé zlyhanie
 * (výnimka — prihlásenie, blok Shoptetu) beh zastaví, ďalší pokus by dopadol
 * rovnako a len by pridal požiadavky na e-shop (`.claude/rules/shoptet-http.md`).
 */
export async function runShoptetStateWriteback(
  db: Database,
  config: ShoptetImportConfig,
  now: Date,
): Promise<StateWritebackRunResult> {
  const { productKeys, noopProductKeys, rows } = await selectChangedStateDecisions(db);
  // Produkt bez riadku na zápis (všetky živé varianty už ukončené) — niet čo
  // poslať, označí sa hneď, inak by sa vyberal donekonečna.
  await markStateSynced(db, noopProductKeys, now);
  if (rows.length === 0) return { status: "nothing_changed" };

  // `dedupeStateRowsByCode` sa volá TU (nie len vnútri `buildStatesCsv`),
  // aby `expectedRows` (Log-overenie výsledku importu, `log-attribution.ts`)
  // sedelo s tým, čo `buildStatesCsv` skutočne zapíše — jeden zdroj pravdy.
  const deduped = dedupeStateRowsByCode(rows);
  // Poistka (neplatný názov dostupnosti) vyhodí ešte PRED prvým nahratím.
  const imports = groupStateRowsByColumns(deduped).map((group) => ({ group, csv: buildStatesCsv(group) }));
  let firstFailure: Extract<StateWritebackRunResult, { status: "failed" }> | null = null;
  for (const { group, csv } of imports) {
    let outcome: ShoptetImportOutcome;
    try {
      outcome = await runShoptetImportIsolated({ config, csv, expectedRows: group.length });
    } catch (error) {
      return {
        status: "failed",
        productCount: productKeys.length,
        rowCount: deduped.length,
        processed: null,
        failed: null,
        errorDetail: error instanceof Error ? error.message : String(error),
      };
    }
    if (!outcome.ok) {
      firstFailure ??= {
        status: "failed",
        productCount: productKeys.length,
        rowCount: deduped.length,
        processed: outcome.processed,
        failed: outcome.failed,
        errorDetail: outcome.errorDetail,
      };
      continue;
    }
    await markStateSynced(db, [...new Set(group.map((r) => r.productKey))], now);
  }

  if (firstFailure !== null) return firstFailure;
  return { status: "ok", productCount: productKeys.length, rowCount: deduped.length };
}
