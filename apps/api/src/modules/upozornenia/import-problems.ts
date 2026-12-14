import { and, asc, desc, eq, isNull } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { jobRuns, upozornenie } from "../../db/schema.js";

// Import objednávok beží každých 15 min (`scheduler/jobs.ts`) — hodina sú
// štyri vynechané behy, teda nie bežné oneskorenie.
const ORDERS_STALE_AFTER_MS = 60 * 60 * 1000;
const ORDERS_IMPORT_JOB_NAME = "orders-import";

export interface ImportProblem {
  readonly title: string;
  readonly details: string;
}

/**
 * Čo má svietiť v červenom pruhu na každej obrazovke (issue 611, majiteľ).
 * Odložená karta sa ráta tiež: odloženie ju skryje v zozname, problém trvá.
 * Čerstvosť sa overuje zvlášť, lebo keď plánovač stojí, kartu nemá kto založiť;
 * appka bez jediného úspešného importu (čerstvá inštalácia) sa nehlási.
 */
export async function listImportProblems(db: Database, now: Date): Promise<readonly ImportProblem[]> {
  const cards = await db
    .select({ title: upozornenie.title, details: upozornenie.details })
    .from(upozornenie)
    .where(and(eq(upozornenie.type, "import_shoptet"), isNull(upozornenie.resolvedAt)))
    .orderBy(asc(upozornenie.createdAt));
  const [lastSuccess] = await db
    .select({ startedAt: jobRuns.startedAt })
    .from(jobRuns)
    .where(and(eq(jobRuns.jobName, ORDERS_IMPORT_JOB_NAME), eq(jobRuns.status, "success")))
    .orderBy(desc(jobRuns.startedAt))
    .limit(1);
  if (lastSuccess === undefined || now.getTime() - lastSuccess.startedAt.getTime() <= ORDERS_STALE_AFTER_MS) return cards;
  const since = new Intl.DateTimeFormat("sk-SK", {
    timeZone: "Europe/Bratislava", day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit",
  }).format(lastSuccess.startedAt);
  return [
    { title: "Objednávky zo Shoptetu sa nenačítavajú", details: `Posledné úspešné načítanie: ${since}. Novšie objednávky v appke chýbajú, pozrite ich v Shoptete.` },
    ...cards,
  ];
}
