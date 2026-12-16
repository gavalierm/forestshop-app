import { eq } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import { auditEvents, pairingDecisions, users, variants } from "../src/db/schema.js";
import { createApp } from "../src/http/app.js";
import { resetLoginRateLimit } from "../src/http/login-rate-limit.js";
import { hashPassword } from "../src/modules/auth/passwords.js";
import type { UserRole } from "../src/modules/auth/service.js";
import { insertTestSnapshot } from "./helpers/catalog.js";
import { withCleanDb } from "./helpers/db.js";
import { seedPairingReviewProduct as seedProduct } from "./helpers/pairing-review.js";

// Ručné značky veľkostí: `GET /api/pairing-review/:productKey/sizes` a
// `POST /api/pairing-review/:productKey/size-mark` (recenzia, nález 10).

const HESLO = "test-heslo-abc"; // testovacie údaje, nie tajomstvo

let close: (() => Promise<void>) | undefined;

afterEach(async () => {
  await close?.();
  close = undefined;
  resetLoginRateLimit();
});

async function boot(role: UserRole) {
  const ctx = await withCleanDb();
  close = ctx.close;
  await ctx.db.insert(users).values({ email: "znacky@forestshop.sk", passwordHash: await hashPassword(HESLO), displayName: "Značky", role });
  const app = createApp(ctx.db, { cookieSecure: false });
  const login = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "znacky@forestshop.sk", password: HESLO }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const snapshotId = await insertTestSnapshot(ctx.db);
  await seedProduct(ctx.db, snapshotId, "SZ", { name: "Bunda", variants: [{ code: "SZ/M" }, { code: "SZ/L" }] });
  await seedProduct(ctx.db, snapshotId, "INY", { name: "Iný produkt", variants: [{ code: "INY/M" }] });
  return { app, cookie, db: ctx.db };
}

function mark(app: ReturnType<typeof createApp>, cookie: string, productKey: string, body: unknown) {
  return app.request(`/api/pairing-review/${productKey}/size-mark`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });
}

it("GET .../sizes vráti veľkosti produktu so značkou, pôvodom značky a rozhodnutím produktu; bez prihlásenia 401", async () => {
  const { app, cookie, db } = await boot("citanie");
  expect((await app.request("/api/pairing-review/SZ/sizes")).status).toBe(401);
  // Ručné vypnutie v Shoptete: import ho zapíše so synced = značka.
  const at = new Date("2026-12-16T10:00:00Z");
  await db.update(variants).set({ manualOffAt: at, manualOffSyncedAt: at }).where(eq(variants.code, "SZ/M"));
  const [user] = await db.select({ id: users.id }).from(users);
  if (user === undefined) throw new Error("používateľ chýba");
  await db.insert(pairingDecisions).values({ productKey: "SZ", status: "unavailable", url: null, decidedBy: user.id, decidedAt: at, updatedAt: at });
  const res = await app.request("/api/pairing-review/SZ/sizes", { headers: { cookie } });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { readonly sizes: readonly { readonly code: string; readonly marked: boolean; readonly markedInShoptet: boolean; readonly productDecision: string | null }[] };
  expect(body.sizes.map((s) => [s.code, s.marked, s.markedInShoptet, s.productDecision])).toEqual([
    ["SZ/L", false, false, "unavailable"],
    ["SZ/M", true, true, "unavailable"],
  ]);
});

it("POST .../size-mark: iná rola 403, nič sa nezapíše", async () => {
  const { app, cookie, db } = await boot("citanie");
  expect((await mark(app, cookie, "SZ", { code: "SZ/M", mark: "off" })).status).toBe(403);
  const [row] = await db.select({ manualOffAt: variants.manualOffAt }).from(variants).where(eq(variants.code, "SZ/M"));
  expect(row?.manualOffAt).toBeNull();
});

it("POST .../size-mark: kód iného produktu 404, ukončená veľkosť 400, neplatné telo 400", async () => {
  const { app, cookie, db } = await boot("manazer");
  expect((await mark(app, cookie, "SZ", { code: "INY/M", mark: "off" })).status).toBe(404);
  await db.update(variants).set({ variantVisibility: "0" }).where(eq(variants.code, "SZ/L"));
  const ended = await mark(app, cookie, "SZ", { code: "SZ/L", mark: "off" });
  expect(ended.status).toBe(400);
  expect(await ended.json()).toEqual({ error: "Predaj tejto veľkosti skončil — značka sa jej nenastavuje" });
  expect((await mark(app, cookie, "SZ", { code: "SZ/M", mark: "zapnut" })).status).toBe(400);
  expect((await mark(app, cookie, "SZ", { code: "", mark: "off" })).status).toBe(400);
  expect((await mark(app, cookie, "SZ", { mark: "off" })).status).toBe(400);
  const rows = await db.select({ code: variants.code, manualOffAt: variants.manualOffAt }).from(variants).orderBy(variants.code);
  expect(rows).toEqual([
    { code: "INY/M", manualOffAt: null },
    { code: "SZ/L", manualOffAt: null },
    { code: "SZ/M", manualOffAt: null },
  ]);
});

it("POST .../size-mark: značka a zrušenie; audit iba pri skutočnej zmene", async () => {
  const { app, cookie, db } = await boot("manazer");
  for (const body of [{ code: "SZ/M", mark: "off" }, { code: "SZ/M", mark: "off" }, { code: "SZ/M", mark: "clear" }, { code: "SZ/M", mark: "clear" }]) {
    const res = await mark(app, cookie, "SZ", body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ...body });
  }
  const [row] = await db.select({ manualOffAt: variants.manualOffAt }).from(variants).where(eq(variants.code, "SZ/M"));
  expect(row?.manualOffAt).toBeNull();
  const events = await db.select({ action: auditEvents.action }).from(auditEvents).where(eq(auditEvents.entityId, "SZ/M"));
  expect(events.map((e) => e.action).sort()).toEqual(["variant.manual_off.cleared", "variant.manual_off.set"]);
});
