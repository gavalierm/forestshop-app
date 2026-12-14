import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq, isNotNull } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import { upozornenie, variants } from "../src/db/schema.js";
import type { CatalogIngestOptions } from "../src/modules/catalog/ingest.js";
import { CATALOG_REJECTED_DEDUP_KEY, importCatalog } from "../src/modules/catalog/import-with-alert.js";
import { DEFAULT_SNAPSHOT_LIMITS } from "../src/modules/catalog/validation.js";
import { withCleanDb } from "./helpers/db.js";

// Issue 611: v Shoptete ubudla pätina katalógu (zmazané ukončené produkty),
// brána zoznam odmietala dni a nikto o tom nevedel. Potvrdené zmenšenie sa musí
// dať prijať a odmietnutie musí byť vidieť na nástenke.
const FIXTURE = readFileSync(
  fileURLToPath(new URL("../src/modules/catalog/fixtures/shoptet-sample.csv", import.meta.url)),
);
const LIMITS = { ...DEFAULT_SNAPSHOT_LIMITS, minByteSize: 1_000, absoluteMinRows: 10 };
const NOW = new Date("2026-12-14T10:20:00Z");

let close: (() => Promise<void>) | undefined;
let rawDir: string | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  if (rawDir !== undefined) await rm(rawDir, { recursive: true, force: true });
  rawDir = undefined;
});

/** Prvých `count` záznamov fixtúry aj s hlavičkou (popisy majú CRLF v úvodzovkách). */
function firstRecords(count: number): Buffer {
  let inQuotes = false;
  let seen = 0;
  for (let i = 0; i < FIXTURE.length; i += 1) {
    if (FIXTURE[i] === 0x22) inQuotes = !inQuotes;
    else if (FIXTURE[i] === 0x0a && !inQuotes) {
      seen += 1;
      if (seen === count + 1) return FIXTURE.subarray(0, i + 1);
    }
  }
  throw new Error(`Fixtúra nemá ${String(count)} záznamov`);
}

async function boot() {
  const ctx = await withCleanDb();
  close = ctx.close;
  const dir = await mkdtemp(join(tmpdir(), "forestshop-shrink-"));
  rawDir = dir;
  const run = (body: Buffer, hour: number, extra: Partial<CatalogIngestOptions> = {}) =>
    importCatalog(ctx.db, {
      fetchExport: () => Promise.resolve({ body, sourceLabel: "fixtúra" }),
      now: new Date(NOW.getTime() + hour * 3_600_000),
      rawDir: dir,
      limits: LIMITS,
      ...extra,
    });
  const cards = () => ctx.db.select().from(upozornenie).where(eq(upozornenie.dedupKey, CATALOG_REJECTED_DEDUP_KEY));
  return { db: ctx.db, run, cards };
}

it("odmietnutý import založí jednu kartu s dôvodom, opakované odmietnutie ju len obnoví", async () => {
  const { run, cards } = await boot();
  expect((await run(FIXTURE, 0)).status).toBe("accepted");
  expect(await cards()).toHaveLength(0);

  expect((await run(firstRecords(12), 1)).status).toBe("rejected");
  expect((await run(firstRecords(12), 2)).status).toBe("rejected");

  const rows = await cards();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.type).toBe("import_shoptet");
  expect(rows[0]?.source).toBe("appka");
  expect(rows[0]?.resolvedAt).toBeNull();
  expect(rows[0]?.details).toContain("Export má 12 riadkov");
});

it("confirmedRowCount prijme potvrdené zmenšenie, zmiznuté varianty označí ako chýbajúce a kartu zatvorí", async () => {
  const { db, run, cards } = await boot();
  await run(FIXTURE, 0);
  await run(firstRecords(12), 1);

  const result = await run(firstRecords(12), 2, { confirmedRowCount: 12 });
  expect(result).toMatchObject({ status: "accepted", variantCount: 12 });

  const all = await db.select({ code: variants.code }).from(variants);
  const missing = await db.select({ code: variants.code }).from(variants).where(isNotNull(variants.missingSince));
  expect(missing).toHaveLength(all.length - 12);
  expect((await cards())[0]?.resolvedAt).not.toBeNull();

  // Nový základ: ďalší bežný import rovnakej veľkosti už potvrdenie nepotrebuje.
  expect((await run(firstRecords(11), 3)).status).toBe("accepted");
});

it("confirmedRowCount neobíde potvrdený počet, absolútne minimum ani povinné stĺpce", async () => {
  const { run } = await boot();
  await run(FIXTURE, 0);

  // Medzi kontrolou a spustením sa export ešte raz prudko zmenšil (12 < 80 % z 25).
  expect((await run(firstRecords(12), 1, { confirmedRowCount: 25 })).status).toBe("rejected");
  expect((await run(firstRecords(5), 1, { confirmedRowCount: 5 })).status).toBe("rejected");

  const withoutSupplier = Buffer.from(FIXTURE.toString("latin1").replace("supplier", "suppliex"), "latin1");
  expect((await run(withoutSupplier, 2, { confirmedRowCount: 12 })).status).toBe("rejected");
});

it("duplicitný import (rovnaký obsah ako prijatý) otvorenú kartu zatvorí", async () => {
  const { run, cards } = await boot();
  await run(FIXTURE, 0);
  await run(firstRecords(12), 1);
  expect((await run(FIXTURE, 2)).status).toBe("duplicate");
  expect((await cards())[0]?.resolvedAt).not.toBeNull();
});
