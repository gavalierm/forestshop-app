import type { Database } from "../../db/client.js";
import { runImportWithAlert } from "../upozornenia/import-alert.js";
import { ingestOrders, type OrdersIngestOptions, type OrdersIngestResult } from "./ingest.js";

export const ORDERS_REJECTED_DEDUP_KEY = "objednavky-import-neprebehol";

/** Vstupný bod importu objednávok pre VŠETKÝCH volajúcich (plánovač, tlačidlo, CLI). */
export function importOrders(db: Database, options: OrdersIngestOptions): Promise<OrdersIngestResult> {
  return runImportWithAlert(
    db,
    {
      dedupKey: ORDERS_REJECTED_DEDUP_KEY,
      title: "Objednávky zo Shoptetu sa neaktualizujú",
      impact: "Nové objednávky zatiaľ nie sú v appke.",
      now: options.now,
    },
    () => ingestOrders(db, options),
  );
}
