// Audit prihlasovania 15. 12. 2026: záznam prihlásení a limit pred novým prihlásením do Shoptet administrácie.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardShoptetAdminSession, resetShoptetBackoff } from "../shoptet-http/backoff.js";
import { LOGIN_FAIL_STOP_MS, LOGIN_GAP_MS, loginRefusal, readLoginLedger, readStorageState, recordLoginAttempt } from "./admin-session-store.js";

const MINUTE_MS = 60_000;
const T0 = Date.parse("2026-12-15T12:00:00Z");

describe("záznam prihlásení do administrácie", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "shoptet-admin-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("bez záznamu prihlásenie smie; po prihlásení ďalšie do 10 min nie", async () => {
    expect(loginRefusal(await readLoginLedger(dir), T0)).toBeNull();
    await recordLoginAttempt(dir, true, T0);
    expect(loginRefusal(await readLoginLedger(dir), T0 + 5 * MINUTE_MS)).toMatch(/opakované prihlásenie sa neposiela/);
    expect(loginRefusal(await readLoginLedger(dir), T0 + LOGIN_GAP_MS + 1)).toBeNull();
  });

  it("najviac 3 prihlásenia za hodinu", async () => {
    await recordLoginAttempt(dir, true, T0);
    await recordLoginAttempt(dir, true, T0 + 11 * MINUTE_MS);
    await recordLoginAttempt(dir, true, T0 + 22 * MINUTE_MS);
    expect(loginRefusal(await readLoginLedger(dir), T0 + 33 * MINUTE_MS)).toMatch(/3 prihlásenia/);
    expect(loginRefusal(await readLoginLedger(dir), T0 + 61 * MINUTE_MS)).toBeNull();
  });

  it("neúspešné prihlásenie zastaví ďalšie na 24 h", async () => {
    await recordLoginAttempt(dir, false, T0, "formulár ostal");
    expect(loginRefusal(await readLoginLedger(dir), T0 + 2 * 60 * MINUTE_MS)).toMatch(/zastavené/);
    expect(loginRefusal(await readLoginLedger(dir), T0 + LOGIN_FAIL_STOP_MS + 1)).toBeNull();
  });

  it("chýbajúci alebo poškodený stav relácie sa nepoužije; bez priečinka sa nič nečíta", async () => {
    expect(await readStorageState(dir)).toBeUndefined();
    expect(await readStorageState(undefined)).toBeUndefined();
  });
});

describe("relácie do administrácie idú po jednej", () => {
  beforeEach(() => {
    resetShoptetBackoff();
  });

  it("druhá relácia začne až po skončení prvej", async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const first = guardShoptetAdminSession("a", () => new Promise<void>((resolve) => {
      order.push("a-start");
      release = () => { order.push("a-end"); resolve(); };
    }));
    const second = guardShoptetAdminSession("b", () => { order.push("b-start"); return Promise.resolve(); });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["a-start"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["a-start", "a-end", "b-start"]);
  });

  it("zlyhaná relácia nezablokuje ďalšiu", async () => {
    await expect(guardShoptetAdminSession("a", () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await expect(guardShoptetAdminSession("b", () => Promise.resolve(1))).resolves.toBe(1);
  });
});
