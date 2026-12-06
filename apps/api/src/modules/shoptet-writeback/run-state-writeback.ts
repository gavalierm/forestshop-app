import type { Database } from "../../db/client.js";
import { buildClearInStockCsv, buildStatesCsv, dedupeStateRowsByCode, groupStateRowsByColumns } from "./csv.js";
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
 * jednu hlavičku a súbor nenesie prázdne bunky (s applyEmptyValues 0 ich
 * Shoptet ignoruje, s applyEmptyValues 1 by hodnotu vymazali — `csv.ts`);
 * najviac 5 skupín v prvej fáze a 2 v druhej. Všetky riadky jedného produktu
 * jednej fázy sú vždy v jednej skupine, takže `stateSyncedAt` sa označuje po
 * skupinách hneď po jej potvrdenom úspechu. Mäkké zlyhanie
 * (`{ok:false}`, Log ukázal chybu) skupinu len neoznačí a pokračuje ďalšou —
 * otrávená skupina tak neblokuje ostatné (issue 465); tvrdé zlyhanie
 * (výnimka — prihlásenie, blok Shoptetu) beh zastaví, ďalší pokus by dopadol
 * rovnako a len by pridal požiadavky na e-shop (`.claude/rules/shoptet-http.md`).
 *
 * „Už sa nebude predávať" sa zapisuje v TROCH FÁZACH: najprv riadky, ktoré
 * ostávajú viditeľné (`variantVisibility` 1 — jediná viditeľná veľkosť, spolu
 * so zásobou, textom `availabilityOutOfStock` a prípadne `productVisibility`),
 * AŽ po ich potvrdenom úspechu riadky so `variantVisibility` 0 (keby skrytie
 * prešlo a zviditeľnenie nie, produkt by nemal ani jednu viditeľnú veľkosť —
 * stránka vráti HTTP 404), a nakoniec vyprázdnenie `availabilityInStock`
 * (rozhodnutie majiteľa 5. 12. 2026): samostatný import `code;availabilityInStock`
 * s prázdnymi bunkami a voľbou „aplikovať prázdne hodnoty" (`applyEmptyValues:
 * true` — Shoptet prázdnu bunku inak ignoruje), LEN pre varianty s neprázdnym
 * uloženým textom; keď také nie sú, fáza sa vynechá. Produkt, ktorého
 * niektorá fáza zlyhala, sa do ďalšej nepošle; `stateSyncedAt` dostane až po
 * úspechu VŠETKÝCH svojich fáz (opakovaný beh je idempotentný). Kým tretia
 * fáza neprejde, zákazník aj tak vidí „Predaj skončil" (zásoba 0 → Shoptet
 * ukazuje `availabilityOutOfStock`).
 */
export async function runShoptetStateWriteback(
  db: Database,
  config: ShoptetImportConfig,
  now: Date,
): Promise<StateWritebackRunResult> {
  const { productKeys, noopProductKeys, rows, clearInStockRows } = await selectChangedStateDecisions(db);
  // Produkt bez riadku na zápis (všetky živé veľkosti už ukončené) — niet čo
  // poslať, označí sa hneď, inak by sa vyberal donekonečna.
  await markStateSynced(db, noopProductKeys, now);
  if (rows.length === 0) return { status: "nothing_changed" };

  // `dedupeStateRowsByCode` sa volá TU (nie len vnútri `buildStatesCsv`),
  // aby `expectedRows` (Log-overenie výsledku importu, `log-attribution.ts`)
  // sedelo s tým, čo `buildStatesCsv` skutočne zapíše — jeden zdroj pravdy.
  const deduped = dedupeStateRowsByCode(rows);
  const hidden = deduped.filter((r) => r.variantVisibility === "0");
  const clearProducts = new Set(clearInStockRows.map((r) => r.productKey));
  // Produkty, ktoré po prvej fáze ešte čaká ďalšia — označia sa až po nej.
  const laterPhaseProducts = new Set([...hidden.map((r) => r.productKey), ...clearProducts]);
  // Poistky (neplatný názov dostupnosti, iný tvar vyprázdňovacieho CSV)
  // vyhodia ešte PRED prvým nahratím.
  const firstPhase = groupStateRowsByColumns(deduped.filter((r) => r.variantVisibility !== "0")).map((group) => ({ group, csv: buildStatesCsv(group) }));
  for (const group of groupStateRowsByColumns(hidden)) buildStatesCsv(group);
  const clearCsv = (keep: readonly { readonly code: string }[]): Buffer => buildClearInStockCsv(keep.map((r) => ({ code: r.code, availabilityInStock: "" })));
  if (clearInStockRows.length > 0) clearCsv(clearInStockRows);

  type Failed = Extract<StateWritebackRunResult, { status: "failed" }>;
  const failedResult = (processed: number | null, failed: number | null, errorDetail: string | null): Failed => ({
    status: "failed",
    productCount: productKeys.length,
    rowCount: deduped.length,
    processed,
    failed,
    errorDetail,
  });
  // `null` = úspech; tvrdé zlyhanie (`hard`) beh zastaví.
  const importCsv = async (
    expectedRows: number,
    csv: Buffer,
    applyEmptyValues: boolean,
  ): Promise<{ readonly failure: Failed; readonly hard: boolean } | null> => {
    let outcome: ShoptetImportOutcome;
    try {
      outcome = await runShoptetImportIsolated({ config, csv, expectedRows, applyEmptyValues });
    } catch (error) {
      return { failure: failedResult(null, null, error instanceof Error ? error.message : String(error)), hard: true };
    }
    return outcome.ok ? null : { failure: failedResult(outcome.processed, outcome.failed, outcome.errorDetail), hard: false };
  };

  let firstFailure: Failed | null = null;
  const failedProducts = new Set<string>();
  for (const { group, csv } of firstPhase) {
    const result = await importCsv(group.length, csv, false);
    const keys = [...new Set(group.map((r) => r.productKey))];
    if (result !== null) {
      if (result.hard) return result.failure;
      firstFailure ??= result.failure;
      for (const key of keys) failedProducts.add(key);
      continue;
    }
    await markStateSynced(db, keys.filter((key) => !laterPhaseProducts.has(key)), now);
  }

  // Druhá fáza — skrytie ostatných veľkostí, LEN produktom s úspešnou prvou fázou.
  for (const group of groupStateRowsByColumns(hidden.filter((r) => !failedProducts.has(r.productKey)))) {
    const result = await importCsv(group.length, buildStatesCsv(group), false);
    const keys = [...new Set(group.map((r) => r.productKey))];
    if (result !== null) {
      if (result.hard) return result.failure;
      firstFailure ??= result.failure;
      for (const key of keys) failedProducts.add(key);
      continue;
    }
    await markStateSynced(db, keys.filter((key) => !clearProducts.has(key)), now);
  }

  // Tretia fáza — vyprázdnenie `availabilityInStock` (applyEmptyValues 1), LEN
  // produktom s úspešnými predchádzajúcimi fázami.
  const clear = clearInStockRows.filter((r) => !failedProducts.has(r.productKey));
  if (clear.length > 0) {
    const result = await importCsv(clear.length, clearCsv(clear), true);
    if (result !== null) return result.hard ? result.failure : (firstFailure ?? result.failure);
    await markStateSynced(db, [...new Set(clear.map((r) => r.productKey))], now);
  }

  return firstFailure ?? { status: "ok", productCount: productKeys.length, rowCount: deduped.length };
}
