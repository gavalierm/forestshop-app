import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildWritebackCsv } from "../src/modules/shoptet-writeback/csv.js";
import { readStorageState } from "../src/modules/shoptet-writeback/admin-session-store.js";
import { runShoptetImport } from "../src/modules/shoptet-writeback/playwright-import.js";
import { startShoptetFixture, type ShoptetFixture } from "./helpers/shoptet-fixture.js";

// Doplnok k PR 616: čo sa NESMIE brať ako platná relácia a kedy sa odoslané
// prihlásenie musí započítať do limitu. Vždy proti fixture, nikdy proti Shoptetu.
describe("prihlásenie do administrácie: stránka „login attack“ a prerušené prihlásenie", () => {
  let fixture: ShoptetFixture;
  let sessionDir: string;

  beforeEach(async () => {
    fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo" });
    sessionDir = await mkdtemp(join(tmpdir(), "shoptet-admin-login-"));
  });
  afterEach(async () => {
    await fixture.close();
    await rm(sessionDir, { recursive: true, force: true });
  });

  const run = (): Promise<unknown> =>
    runShoptetImport({
      config: {
        loginUrl: `${fixture.baseUrl}/admin/`,
        importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
        logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
        user: "manager",
        password: "tajneheslo",
        sessionDir,
      },
      csv: buildWritebackCsv([{ code: "A/S", pairCode: "1", internalNote: "https://dodavatel.example/a" }]),
      expectedRows: 1,
      resultPollRetries: 1,
      resultPollWaitMs: 10,
    });

  it("presmerovanie na „login attack“ nie je platná relácia: zrozumiteľná chyba, nič sa neodošle ani neuloží", async () => {
    fixture.showLoginAttackPage("always");
    await expect(run()).rejects.toThrow(/login attack/);
    expect(fixture.loginCount()).toBe(0);
    expect(await readStorageState(sessionDir)).toBeUndefined();
  }, 60_000);

  it("„login attack“ po odoslaní prihlásenia je neúspech a zastaví ďalšie prihlásenia", async () => {
    fixture.showLoginAttackPage("after-login");
    await expect(run()).rejects.toThrow(/login attack/);
    expect(fixture.loginCount()).toBe(1);
    expect(await readStorageState(sessionDir)).toBeUndefined();
    fixture.showLoginAttackPage("never");
    fixture.expireSessions();
    await expect(run()).rejects.toThrow(/prihlásenie je zastavené/);
    expect(fixture.loginCount()).toBe(1);
  }, 60_000);

  it("prihlásenie bez odpovede sa započíta do limitu, ďalší beh hneď nové nepošle", async () => {
    fixture.dropLoginResponse();
    await expect(run()).rejects.toThrow(/Timeout/);
    expect(fixture.loginCount()).toBe(1);
    await expect(run()).rejects.toThrow(/neposlalo/);
    expect(fixture.loginCount()).toBe(1);
  }, 120_000);
});
