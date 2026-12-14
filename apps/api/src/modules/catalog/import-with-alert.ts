import type { Database } from "../../db/client.js";
import { runImportWithAlert } from "../upozornenia/import-alert.js";
import { ingestCatalog, type CatalogIngestOptions, type CatalogIngestResult } from "./ingest.js";

export const CATALOG_REJECTED_DEDUP_KEY = "katalog-odmietnuty";

/** Vstupný bod importu katalógu pre VŠETKÝCH volajúcich (plánovač, tlačidlo, CLI). */
export function importCatalog(db: Database, options: CatalogIngestOptions): Promise<CatalogIngestResult> {
  return runImportWithAlert(
    db,
    {
      dedupKey: CATALOG_REJECTED_DEDUP_KEY,
      title: "Zoznam produktov zo Shoptetu sa neaktualizuje",
      impact: "Appka nepozná nové produkty, ich objednané položky môžu chýbať v Na objednanie.",
      now: options.now,
    },
    () => ingestCatalog(db, options),
  );
}
