import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import { orderLines, upozornenie } from "../src/db/schema.js";
import { ingestOrders } from "../src/modules/orders/ingest.js";
import { SKIPPED_ITEMS_DEDUP_KEY } from "../src/modules/orders/skipped-upozornenia.js";
import { withCleanDb } from "./helpers/db.js";
import { insertTestVariant } from "./helpers/orders.js";
import { buildReturnStatusCsv, RETURN_STATUS_CSV_HEADER } from "./helpers/orders-return-csv.js";

// Issue 611: objednávka 20262753 bola v appke bez položiek, lebo jej kód
// `18566/L` katalóg nepoznal. Preskočenie videl len log, nikto z obchodu.
const NOW = new Date("2026-12-14T18:30:00Z");

let close: (() => Promise<void>) | undefined;
let rawDir: string | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  if (rawDir !== undefined) await rm(rawDir, { recursive: true, force: true });
  rawDir = undefined;
});

async function boot() {
  const ctx = await withCleanDb();
  close = ctx.close;
  const dir = await mkdtemp(join(tmpdir(), "forestshop-orders-skipped-raw-"));
  rawDir = dir;
  const run = (rows: readonly (readonly [code: string, itemCode: string, statusName: string])[]) =>
    ingestOrders(ctx.db, {
      fetchExport: () =>
        Promise.resolve({
          body: buildReturnStatusCsv(
            RETURN_STATUS_CSV_HEADER,
            rows.map(([code, itemCode, statusName]) => ({
              code,
              date: "2026-12-14 14:48:48",
              statusName,
              billFullName: "Ján Novák",
              itemName: "Bunda",
              itemAmount: "1",
              itemCode,
            })),
          ),
          sourceLabel: "fixtúra",
        }),
      now: NOW,
      rawDir: dir,
      windowStart: new Date("2020-01-01T00:00:00Z"),
      windowEnd: new Date("2030-01-01T00:00:00Z"),
    });
  const cards = () => ctx.db.select().from(upozornenie).where(eq(upozornenie.dedupKey, SKIPPED_ITEMS_DEDUP_KEY));
  return { db: ctx.db, run, cards };
}

it("vynechané položky nevybavených objednávok sú v jednej karte, po doplnení katalógu sa karta zatvorí", async () => {
  const { db, run, cards } = await boot();
  await insertTestVariant(db, "40237/XL");
  const rows = [
    ["20262753", "18566/L", "Vybavuje sa"],
    ["20262694", "18635", "Vybavuje sa"],
    ["20262695", "40237/XL", "Vybavuje sa"],
  ] as const;

  expect(await run(rows)).toMatchObject({ status: "accepted", skippedItemCount: 2 });
  const [card, ...rest] = await cards();
  expect(rest).toHaveLength(0);
  expect(card?.type).toBe("import_shoptet");
  expect(card?.resolvedAt).toBeNull();
  expect(card?.title).toContain("2 položky");
  expect(card?.details).toContain("Objednávka 20262753: kód 18566/L");
  expect(card?.details).toContain("Objednávka 20262694: kód 18635");
  expect(card?.details).not.toContain("20262695");

  await insertTestVariant(db, "18566/L");
  await insertTestVariant(db, "18635");
  expect(await run(rows)).toMatchObject({ status: "accepted", skippedItemCount: 0 });
  expect(await db.select().from(orderLines)).toHaveLength(3);
  expect((await cards())[0]?.resolvedAt).not.toBeNull();
});

it("vynechaná položka už vybavenej objednávky kartu nezaloží", async () => {
  const { run, cards } = await boot();
  expect(await run([["20260001", "STARY-KOD", "Vybavená"]])).toMatchObject({ skippedItemCount: 1 });
  expect(await cards()).toHaveLength(0);
});
