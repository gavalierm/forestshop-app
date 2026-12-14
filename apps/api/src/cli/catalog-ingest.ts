// Ručný import katalógu z príkazového riadka:
//   node apps/api/dist/cli/catalog-ingest.js [--accept-shrink=<počet riadkov>]   (produkčný kontajner)
//   DATABASE_URL=… SHOPTET_EXPORT_URL=… pnpm catalog:ingest      (lokálne)
// Prihlasovací údaj je v `hash` parametri SHOPTET_EXPORT_URL — nikdy sa nevypisuje
// ani neukladá (sourceLabel prechádza cez redactUrl).
//
// `--accept-shrink=<počet riadkov>` (issue 611): jednorazovo porovná export s
// TÝMTO overeným počtom namiesto posledného prijatého importu. Použi ho AŽ keď je overené, že produkty zo Shoptetu
// naozaj zmizli — postup je v `.claude/rules/catalog.md`.
//
// Exit kód MUSÍ rozlíšiť prijatý import od odmietnutého — operátor sa spolieha
// na $?, nie len na text výstupu. `duplicate` (rovnaký obsah ako naposledy) je
// úspech (katalóg je aktuálny, len nebolo čo zapisovať), `rejected` je zlyhanie
// (exit 1) s dôvodom v zrozumiteľnej slovenčine.
import { parseArgs } from "node:util";
import { createDb } from "../db/client.js";
import { loadEnv } from "../env.js";
import { createHttpExportFetcher } from "../modules/catalog/fetcher.js";
import { importCatalog } from "../modules/catalog/import-with-alert.js";
import type { CatalogIngestResult } from "../modules/catalog/ingest.js";

function popis(result: CatalogIngestResult): string {
  switch (result.status) {
    case "accepted":
      return (
        `Import prijatý: ${String(result.variantCount)} variantov, ` +
        `${String(result.productCount)} produktov, ${String(result.missingCount)} ` +
        `novo chýbajúcich, ${String(result.issueCount)} problémov so záznamami.`
      );
    case "duplicate":
      return "Import preskočený — rovnaký obsah export už bol prijatý skôr, katalóg je aktuálny.";
    case "rejected":
      return `Import odmietnutý: ${result.reason}`;
  }
}

// Strict režim: preklep v prepínači skončí chybou, nie tichým bežným importom.
const { values: args } = parseArgs({ options: { "accept-shrink": { type: "string" } } });

const shrinkArg = args["accept-shrink"];
if (shrinkArg !== undefined && !/^[1-9]\d*$/.test(shrinkArg)) {
  throw new Error("--accept-shrink potrebuje overený počet riadkov exportu, napr. --accept-shrink=11876");
}

const env = loadEnv();
if (env.SHOPTET_EXPORT_URL === undefined) {
  throw new Error("Chýba SHOPTET_EXPORT_URL — bez adresy exportu sa nedá nič stiahnuť");
}

const { db, pool } = createDb(env.DATABASE_URL);
let result: CatalogIngestResult;
try {
  result = await importCatalog(db, {
    fetchExport: createHttpExportFetcher({ url: env.SHOPTET_EXPORT_URL }),
    now: new Date(),
    rawDir: env.CATALOG_RAW_DIR,
    ...(shrinkArg === undefined ? {} : { confirmedRowCount: Number(shrinkArg) }),
  });
} finally {
  await pool.end();
}

console.log(popis(result));
console.log(JSON.stringify(result));
if (result.status === "rejected") process.exitCode = 1;
