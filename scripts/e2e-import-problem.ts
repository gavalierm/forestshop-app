// Pomôcka pre `import-problems.spec.ts` (issue 611): `on` vloží dávny posledný
// úspešný import objednávok (appka potom hlási, že sa nenačítavajú), `off` ho
// zmaže. LEN testovacia databáza.
import { and, eq } from "drizzle-orm";
import { createDb } from "../apps/api/src/db/client.js";
import { jobRuns } from "../apps/api/src/db/schema.js";
import { ORDERS_IMPORT_JOB_NAME } from "../apps/api/src/modules/scheduler/jobs.js";

const url = process.env["DATABASE_URL"];
const mode = process.argv[2];
if (url === undefined || url === "") throw new Error("Chýba DATABASE_URL testovacej databázy");
if (mode !== "on" && mode !== "off") throw new Error("Použitie: e2e-import-problem.ts on|off");

const startedAt = new Date("2020-01-01T09:00:00Z");
const { db, pool } = createDb(url);
try {
  if (mode === "on") await db.insert(jobRuns).values({ jobName: ORDERS_IMPORT_JOB_NAME, startedAt, status: "success" });
  else await db.delete(jobRuns).where(and(eq(jobRuns.jobName, ORDERS_IMPORT_JOB_NAME), eq(jobRuns.startedAt, startedAt)));
} finally {
  await pool.end();
}
