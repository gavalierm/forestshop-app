// Pomôcka pre `import-problems.spec.ts` (issue 611): `on` vloží dávny posledný
// úspešný import objednávok (appka potom hlási, že sa nenačítavajú), `off` ho
// zmaže. LEN testovacia databáza.
import { createDb } from "../apps/api/src/db/client.js";
import { ORDERS_IMPORT_JOB_NAME } from "../apps/api/src/modules/scheduler/jobs.js";

const url = process.env["DATABASE_URL"];
const mode = process.argv[2];
if (url === undefined || url === "") throw new Error("Chýba DATABASE_URL testovacej databázy");
if (mode !== "on" && mode !== "off") throw new Error("Použitie: e2e-import-problem.ts on|off");

const startedAt = new Date("2020-01-01T09:00:00Z");
const { pool } = createDb(url);
try {
  await pool.query(
    mode === "on"
      ? "insert into job_run (job_name, started_at, status) values ($1, $2, 'success')"
      : "delete from job_run where job_name = $1 and started_at = $2",
    [ORDERS_IMPORT_JOB_NAME, startedAt],
  );
} finally {
  await pool.end();
}
