import { afterEach, expect, it } from "vitest";
import { jobRuns, users } from "../src/db/schema.js";
import { createApp } from "../src/http/app.js";
import { resetLoginRateLimit } from "../src/http/login-rate-limit.js";
import { hashPassword } from "../src/modules/auth/passwords.js";
import { autoResolveByDedupKey, postponeUpozornenie, upsertUpozornenie } from "../src/modules/upozornenia/service.js";
import { withCleanDb } from "./helpers/db.js";

// Issue 611: podklad pre červený pruh na každej obrazovke.
const HESLO = "test-heslo-abc";
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  resetLoginRateLimit();
});

async function boot() {
  const ctx = await withCleanDb();
  close = ctx.close;
  await ctx.db.insert(users).values({ email: "c@forestshop.sk", passwordHash: await hashPassword(HESLO), displayName: "Test", role: "citanie" });
  const app = createApp(ctx.db, { cookieSecure: false });
  const login = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "c@forestshop.sk", password: HESLO }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const problems = async () => {
    const res = await app.request("/api/import-problems", { headers: { cookie } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { problems: readonly { title: string; details: string }[] }).problems;
  };
  const ordersRun = (minutesAgo: number, status: "success" | "failure") =>
    ctx.db.insert(jobRuns).values({ jobName: "orders-import", startedAt: new Date(Date.now() - minutesAgo * 60_000), status });
  return { app, db: ctx.db, problems, ordersRun };
}

it("bez prihlásenia vráti 401, bez problému prázdny zoznam (aj keď import ešte nikdy nebežal)", async () => {
  const { app, problems } = await boot();
  expect((await app.request("/api/import-problems")).status).toBe(401);
  expect(await problems()).toEqual([]);
});

it("otvorená karta importu je problém aj po odložení, vyriešená a karty iných typov nie", async () => {
  const { db, problems } = await boot();
  const now = new Date();
  await upsertUpozornenie(db, { type: "vlastna_poznamka", source: "vlastne", title: "Poznámka", now });
  const card = await upsertUpozornenie(db, {
    type: "import_shoptet", source: "appka", title: "V Na objednanie chýba 1 položka", details: "Objednávka 20262753: kód 18566/L", dedupKey: "k", now,
  });
  await postponeUpozornenie(db, { id: card.id, postponedUntil: new Date(now.getTime() + 86_400_000), now });
  expect(await problems()).toEqual([{ title: "V Na objednanie chýba 1 položka", details: "Objednávka 20262753: kód 18566/L" }]);

  await autoResolveByDedupKey(db, "k", now);
  expect(await problems()).toEqual([]);
});

it("posledné úspešné načítanie objednávok staršie než hodina je problém, aj keď kartu nemal kto založiť", async () => {
  const { problems, ordersRun } = await boot();
  await ordersRun(90, "success");
  await ordersRun(5, "failure");
  const found = await problems();
  expect(found).toHaveLength(1);
  expect(found[0]?.title).toContain("Automatické načítavanie objednávok stojí");

  await ordersRun(10, "success");
  expect(await problems()).toEqual([]);
});
