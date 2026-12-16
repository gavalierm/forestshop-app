import type { Database } from "../../db/client.js";
import { log } from "../../logger.js";
import { AVAILABILITY_FIELDS } from "../shop-availability/states.js";
import { buildClearAvailabilityCsv, buildStatesCsv, dedupeStateRowsByCode, groupStateRowsByColumns, type StateCsvRow } from "./csv.js";
import type { ShoptetImportConfig } from "./config.js";
import { markStateSynced } from "./mark-state-synced.js";
import { runShoptetImportIsolated, type ShoptetImportOutcome } from "./playwright-import.js";
import { completeSaleEndedShopStockCards, markSizeMarksSynced, raiseSaleEndedShopStockCards } from "./sale-ended-shop-stock.js";
import { selectChangedStateDecisions } from "./select-states.js";
import { raiseSupplierWarehouseCard, recordWrittenStock, resolveStateStockColumn, resolveSupplierWarehouseCard, withStockWriteLock } from "./supplier-warehouse.js";

export type StateWritebackRunResult =
  | { readonly status: "nothing_changed" }
  // E-shop má viac skladov a sklad dodávateľov nie je známy — nič sa nenahralo,
  // karta je v Upozorneniach, `shoptetWritebackJob` zapíše `job_run` ako zlyhanie.
  | { readonly status: "stopped"; readonly reason: string }
  | {
      readonly status: "ok";
      readonly productCount: number;
      readonly rowCount: number;
      /** Vypredané veľkosti s iným ručným textom dostupnosti — appka ho
       * nemení, iba ohlási (rozhodnutie majiteľa 7. 12. 2026). */
      readonly customAvailabilityTextCodes: readonly string[];
      /** „Predaj skončil" dokončený až teraz, keď predajňa kusy predala (len keď nejaký je). */
      readonly completedAfterSellOut?: readonly string[];
    }
  | {
      readonly status: "failed";
      readonly productCount: number;
      readonly rowCount: number;
      readonly processed: number | null;
      readonly failed: number | null;
      readonly errorDetail: string | null;
      readonly customAvailabilityTextCodes: readonly string[];
      readonly completedAfterSellOut?: readonly string[];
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
 * Fázy: najprv riadky, ktoré ostávajú viditeľné (vypredané riadky a pri
 * „Už sa nebude predávať" `variantVisibility` 1 — jediná viditeľná veľkosť,
 * spolu so zásobou, textom `availabilityOutOfStock` a prípadne
 * `productVisibility`), AŽ po ich potvrdenom úspechu riadky so
 * `variantVisibility` 0 (keby skrytie prešlo a zviditeľnenie nie, produkt by
 * nemal ani jednu viditeľnú veľkosť — stránka vráti HTTP 404), a nakoniec
 * vyprázdňovacie fázy (rozhodnutie majiteľa 5. a 7. 12. 2026): samostatný
 * import `code;availabilityInStock` a potom `code;availabilityOutOfStock`, každý
 * s prázdnymi bunkami a voľbou „aplikovať prázdne hodnoty" (`applyEmptyValues:
 * true` — Shoptet prázdnu bunku inak ignoruje), LEN pre riadky z `clearRows`
 * (`select-states.ts`: ukončený riadok s neprázdnym `availabilityInStock`,
 * vypredaný riadok so starým výslovným „Skladom" / „Momentálne vypredané");
 * fáza bez riadkov sa vynechá. Produkt, ktorého niektorá fáza zlyhala, sa do
 * ďalšej nepošle; `stateSyncedAt` dostane až po úspechu VŠETKÝCH svojich fáz
 * (opakovaný beh je idempotentný). Kým vyprázdnenie neprejde, zákazník vidí
 * ten istý text (zásoba 0 → Shoptet ukazuje `availabilityOutOfStock`, starý
 * výslovný text je rovnaký ako predvolený). Iný ručný text dostupnosti appka
 * nemení a ohlási ho (`customAvailabilityTextCodes` vo výsledku, log v
 * `select-states.ts`). Vyprázdňujú sa aj riadky značiek veľkostí a čakajúceho
 * „Predaj skončil" — tie neoznačujú rozhodnutie produktu.
 *
 * Celý beh (výber, importy, zápis do DB) drží spoločný zámok zápisu zásoby
 * (`withStockWriteLock`) — automatika (`restock/run.ts`) medzitým nezapíše
 * 1000 cez značku, ktorú tento beh práve posiela.
 */
export async function runShoptetStateWriteback(
  db: Database,
  config: ShoptetImportConfig,
  now: Date,
): Promise<StateWritebackRunResult> {
  return withStockWriteLock(db, () => runShoptetStateWritebackLocked(db, config, now));
}

async function runShoptetStateWritebackLocked(
  db: Database,
  config: ShoptetImportConfig,
  now: Date,
): Promise<StateWritebackRunResult> {
  // Skladový stĺpec sa rozhoduje PRED výberom riadkov: pri viacerých skladoch
  // bez známeho skladu dodávateľov sa nenahrá nič (`stock` by vynuloval
  // predajňu) a karta to oznámi hneď, nie až pri prvom rozhodnutí. Ako
  // zlyhanie (`stopped`) sa beh hlási len vtedy, keď naozaj čaká zápis —
  // bez čakajúcich rozhodnutí by Plánovač inak hlásil chybu každú hodinu.
  const stockColumn = await resolveStateStockColumn(db, now);
  if (stockColumn.ok) {
    await resolveSupplierWarehouseCard(db, now);
  } else {
    await raiseSupplierWarehouseCard(db, stockColumn.reason, now);
  }

  const { productKeys, noopProductKeys, rows, clearRows, customTextCodes, pendingSaleEnded, sizeMarkCodes, sizeMarkNoopCodes } =
    await selectChangedStateDecisions(db, stockColumn.ok ? stockColumn.column : null);
  // Produkt bez riadku na zápis (všetky živé veľkosti už ukončené) — niet čo
  // poslať, označí sa hneď, inak by sa vyberal donekonečna. Rovnako značka
  // ukončenej veľkosti.
  await markStateSynced(db, noopProductKeys, now);
  await markSizeMarksSynced(db, sizeMarkNoopCodes, now);
  // Predaj skončil pri kusoch v predajni: rozhodnutie čaká, karta to oznámi.
  if (stockColumn.ok) await raiseSaleEndedShopStockCards(db, pendingSaleEnded, now);
  if (rows.length === 0) return { status: "nothing_changed" };
  if (!stockColumn.ok) return { status: "stopped", reason: stockColumn.reason };
  const column = stockColumn.column;
  // Riadky, po ktorých úspechu sa označí ROZHODNUTIE produktu: nie značka
  // veľkosti (`sizeMark`) a nie čakajúci „Predaj skončil" (kusy v predajni).
  const pending = new Set(pendingSaleEnded.map((p) => p.productKey));
  const sizeMarks = new Set(sizeMarkCodes);
  const decisionKeys = (group: readonly { readonly productKey: string; readonly sizeMark?: true }[]): string[] => [
    ...new Set(group.filter((r) => r.sizeMark !== true && !pending.has(r.productKey)).map((r) => r.productKey)),
  ];

  // `dedupeStateRowsByCode` sa volá TU (nie len vnútri `buildStatesCsv`),
  // aby `expectedRows` (Log-overenie výsledku importu, `log-attribution.ts`)
  // sedelo s tým, čo `buildStatesCsv` skutočne zapíše — jeden zdroj pravdy.
  const deduped = dedupeStateRowsByCode(rows);
  const hidden = deduped.filter((r) => r.variantVisibility === "0");
  const clearPhases = AVAILABILITY_FIELDS.map((field) => ({ field, rows: clearRows.filter((r) => r.field === field) })).filter((phase) => phase.rows.length > 0);
  const clearCsv = (field: (typeof AVAILABILITY_FIELDS)[number], keep: readonly { readonly code: string }[]): Buffer =>
    buildClearAvailabilityCsv(field, keep.map((r) => ({ code: r.code, [field]: "" })));
  // Posledná fáza každého produktu (0 = viditeľné riadky, 1 = skrytie, 2+ =
  // vyprázdňovacie) — `stateSyncedAt` sa označí až po jej úspechu.
  const lastPhase = new Map<string, number>();
  for (const r of deduped) {
    if (r.sizeMark === true || pending.has(r.productKey)) continue;
    lastPhase.set(r.productKey, Math.max(lastPhase.get(r.productKey) ?? 0, r.variantVisibility === "0" ? 1 : 0));
  }
  clearPhases.forEach((phase, i) => {
    for (const r of phase.rows) if (r.sizeMark !== true && !pending.has(r.productKey)) lastPhase.set(r.productKey, 2 + i);
  });
  const finishedAfter = (phase: number, keys: readonly string[]): string[] => keys.filter((key) => lastPhase.get(key) === phase);
  // Poistky (neplatný alebo predvolený text dostupnosti, iný tvar
  // vyprázdňovacieho CSV) vyhodia ešte PRED prvým nahratím.
  const firstPhase = groupStateRowsByColumns(deduped.filter((r) => r.variantVisibility !== "0")).map((group) => ({ group, csv: buildStatesCsv(group, column) }));
  for (const group of groupStateRowsByColumns(hidden)) buildStatesCsv(group, column);
  for (const phase of clearPhases) clearCsv(phase.field, phase.rows);

  const completedAfterSellOut: string[] = [];
  type Failed = Extract<StateWritebackRunResult, { status: "failed" }>;
  const failedResult = (processed: number | null, failed: number | null, errorDetail: string | null): Failed => ({
    status: "failed",
    productCount: productKeys.length,
    rowCount: deduped.length,
    processed,
    failed,
    errorDetail,
    customAvailabilityTextCodes: customTextCodes,
    ...(completedAfterSellOut.length > 0 ? { completedAfterSellOut } : {}),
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
  // Kódy zo zlyhanej skupiny so zásobou (aj značky veľkostí a čakajúci Predaj
  // skončil, ktoré `failedProducts` nenesie) — ich text sa nevyprázdňuje.
  const failedCodes = new Set<string>();
  // Jeden import fázy: po úspechu označí produkty, ktorým to bola posledná
  // fáza; mäkké zlyhanie ich neoznačí a vylúči z ďalších fáz.
  const runGroup = async (
    phase: number,
    keys: readonly string[],
    expectedRows: number,
    csv: Buffer,
    applyEmptyValues: boolean,
  ): Promise<{ readonly failure: Failed; readonly hard: boolean } | null> => {
    const result = await importCsv(expectedRows, csv, applyEmptyValues);
    if (result === null) {
      const finished = finishedAfter(phase, keys);
      await markStateSynced(db, finished, now);
      completedAfterSellOut.push(...(await completeSaleEndedShopStockCards(db, finished, now)));
    } else for (const key of keys) failedProducts.add(key);
    return result;
  };
  // Hlavné fázy nesú zásobu: po úspechu ju zapíše aj do DB (`recordWrittenStock`,
  // 0 v sklade dodávateľov) a označí poslané značky veľkostí.
  const runStockGroup = async (phase: number, group: readonly StateCsvRow[], csv: Buffer): Promise<{ readonly failure: Failed; readonly hard: boolean } | null> => {
    const result = await runGroup(phase, decisionKeys(group), group.length, csv, false);
    if (result !== null) for (const r of group) failedCodes.add(r.code);
    if (result === null) {
      for (const stock of new Set(group.map((r) => r.stock))) {
        await recordWrittenStock(db, group.filter((r) => r.stock === stock).map((r) => r.code), stock, column, new Date());
      }
      await markSizeMarksSynced(db, group.filter((r) => sizeMarks.has(r.code)).map((r) => r.code), now);
    }
    return result;
  };

  for (const { group, csv } of firstPhase) {
    const result = await runStockGroup(0, group, csv);
    if (result?.hard === true) return result.failure;
    firstFailure ??= result?.failure ?? null;
  }

  // Druhá fáza — skrytie ostatných veľkostí, LEN produktom s úspešnou prvou fázou.
  for (const group of groupStateRowsByColumns(hidden.filter((r) => !failedProducts.has(r.productKey)))) {
    const result = await runStockGroup(1, group, buildStatesCsv(group, column));
    if (result?.hard === true) return result.failure;
    firstFailure ??= result?.failure ?? null;
  }

  // Vyprázdňovacie fázy (applyEmptyValues 1, jedno pole na import), LEN
  // produktom s úspešnými predchádzajúcimi fázami.
  for (const [i, phase] of clearPhases.entries()) {
    const keep = phase.rows.filter((r) => !failedProducts.has(r.productKey) && !failedCodes.has(r.code));
    if (keep.length === 0) continue;
    const keys = [...new Set(keep.filter((r) => r.sizeMark !== true && !pending.has(r.productKey)).map((r) => r.productKey))];
    const result = await runGroup(2 + i, keys, keep.length, clearCsv(phase.field, keep), true);
    if (result?.hard === true) return result.failure;
    firstFailure ??= result?.failure ?? null;
  }

  if (completedAfterSellOut.length > 0) {
    log.info({ completedAfterSellOut }, "shoptet stavový zápis: Predaj skončil dokončený po doprodaní (predajňa už kusy nemá), karta zatvorená");
  }
  return (
    firstFailure ?? {
      status: "ok",
      productCount: productKeys.length,
      rowCount: deduped.length,
      customAvailabilityTextCodes: customTextCodes,
      ...(completedAfterSellOut.length > 0 ? { completedAfterSellOut } : {}),
    }
  );
}
