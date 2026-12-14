import type { Database } from "../../db/client.js";
import { log } from "../../logger.js";
import { autoResolveByDedupKey, upsertUpozornenie } from "./service.js";

type ImportOutcome = { readonly status: "accepted" | "duplicate" } | { readonly status: "rejected"; readonly reason: string };

export interface ImportAlert {
  readonly dedupKey: string;
  readonly title: string;
  /** Čo to znamená pre obchod — prvý riadok karty. */
  readonly impact: string;
  readonly now: Date;
}

/**
 * Spustí import zo Shoptetu a stav premietne do JEDNEJ karty na Upozorneniach
 * (issue 611): odmietnutý export aj spadnutý import kartu založia/obnovia,
 * najbližší dobrý ju zatvorí. Bez nej appka týždeň stála na starých dátach a
 * nikto o tom nevedel. Surová chyba ide len do logu (môže byť technická), karta
 * nesie pevnú vetu. Výsledok aj výnimka sa vracajú volajúcemu nezmenené.
 */
export async function runImportWithAlert<T extends ImportOutcome>(db: Database, alert: ImportAlert, run: () => Promise<T>): Promise<T> {
  const raise = (reason: string) =>
    upsertUpozornenie(db, {
      type: "import_shoptet",
      source: "appka",
      title: alert.title,
      details: `${alert.impact}\n${reason}`,
      dedupKey: alert.dedupKey,
      now: alert.now,
    });

  let result: T;
  try {
    result = await run();
  } catch (error) {
    try {
      await raise("Posledný pokus o stiahnutie alebo uloženie zlyhal, appka to skúsi znova sama.");
    } catch (alertError) {
      // Pôvodná chyba importu je dôležitejšia než zlyhaný zápis karty.
      log.error({ alertError: String(alertError), dedupKey: alert.dedupKey }, "kartu o zlyhanom importe sa nepodarilo zapísať");
    }
    throw error;
  }
  if (result.status === "rejected") await raise(result.reason);
  else await autoResolveByDedupKey(db, alert.dedupKey, alert.now);
  return result;
}
