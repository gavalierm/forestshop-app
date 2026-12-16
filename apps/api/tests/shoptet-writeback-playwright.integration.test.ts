import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWritebackCsv } from "../src/modules/shoptet-writeback/csv.js";
import { runShoptetImport, runShoptetImportIsolated } from "../src/modules/shoptet-writeback/playwright-import.js";
import { startShoptetFixture, type ShoptetFixture } from "./helpers/shoptet-fixture.js";

// Reálny Chromium proti LOKÁLNEJ fixture appke (nikdy proti skutočnému
// Shoptetu — issue 122's testová požiadavka). Browser beh môže byť pomalší
// v CI, preto vyšší timeout než ostatné integračné testy.
const TEST_TIMEOUT_MS = 120_000; // issue 460: realny Chromium (~16 s baseline) proti fixture + premenlivy CI runner — rezerva ~8x, nie band-aid (merane zo surodencov, nie odhad)

describe("runShoptetImport (proti fixture, nikdy proti reálnemu Shoptetu)", () => {
  let fixture: ShoptetFixture | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it(
    "prihlási sa, nahrá CSV, over bezpečné nastavenia a potvrdí úspech z Logu",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo" });
      fixture.seedPastEntry();
      const csv = buildWritebackCsv([
        { code: "A/S", pairCode: "1", internalNote: "https://dodavatel.example/a" },
        { code: "A/M", pairCode: "2", internalNote: "https://dodavatel.example/a" },
      ]);

      const outcome = await runShoptetImport({
        config: {
          loginUrl: `${fixture.baseUrl}/admin/`,
          importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
          logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
          user: "manager",
          password: "tajneheslo",
        },
        csv,
        expectedRows: 2,
        resultPollRetries: 3,
        resultPollWaitMs: 100,
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.processed).toBe(2);
      expect(outcome.failed).toBe(0);
      expect(outcome.errorDetail).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  // issue 598: od 21. 10. 2026 Shoptet WAF každé ráno vráti namiesto
  // prihlasovacej stránky blokovú stránku (403) — restock potom padal na
  // nezrozumiteľný „locator.fill: Timeout … getByPlaceholder('E-mail')".
  it(
    "bloková stránka Shoptetu pri prihlásení → zrozumiteľná chyba shoptet_blocked, nie timeout lokátora",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo", blocked: true });
      const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "https://x.example/a" }]);
      const startedAt = Date.now();

      await expect(
        runShoptetImport({
          config: {
            loginUrl: `${fixture.baseUrl}/admin/`,
            importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
            logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
            user: "manager",
            password: "tajneheslo",
          },
          csv,
          expectedRows: 1,
        }),
      ).rejects.toThrow(/^shoptet_blocked:/);
      // Hneď po načítaní stránky, nie až po 30 s čakania na lokátor.
      expect(Date.now() - startedAt).toBeLessThan(25_000);
      expect(fixture.logEntryCount()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "blok počas čítania výsledku z Logu → chyba shoptet_blocked, nie ok:false bez popisu",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo", blockedAfterImport: true });
      const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "https://x.example/a" }]);

      await expect(
        runShoptetImport({
          config: {
            loginUrl: `${fixture.baseUrl}/admin/`,
            importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
            logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
            user: "manager",
            password: "tajneheslo",
          },
          csv,
          expectedRows: 1,
          resultPollRetries: 1,
          resultPollWaitMs: 10,
        }),
      ).rejects.toThrow(/^shoptet_blocked:/);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "text blokovej stránky na stránke so stavom 200 nie je blok, ostane pôvodná chyba",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo", importPageMentionsBlockText: true });
      const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "https://x.example/a" }]);

      await expect(
        runShoptetImport({
          config: {
            loginUrl: `${fixture.baseUrl}/admin/`,
            importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
            logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
            user: "manager",
            password: "tajneheslo",
          },
          csv,
          expectedRows: 1,
        }),
      ).rejects.toThrow(/Nenašiel som import formulár/);
    },
    TEST_TIMEOUT_MS,
  );

  // issue 598: blok, ktorý začne až po prihlásení, nesmie skončiť všeobecnou
  // chybou — restock by bez predpony shoptet_blocked nenaplánoval opakovanie.
  it(
    "bloková stránka až po prihlásení → chyba shoptet_blocked, nie „Nenašiel som import formulár“",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo", blockedAfterLogin: true });
      const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "https://x.example/a" }]);

      await expect(
        runShoptetImport({
          config: {
            loginUrl: `${fixture.baseUrl}/admin/`,
            importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
            logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
            user: "manager",
            password: "tajneheslo",
          },
          csv,
          expectedRows: 1,
        }),
      ).rejects.toThrow(/^shoptet_blocked:/);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "throws when the credentials are wrong — never silently 'succeeds'",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo" });
      fixture.seedPastEntry();
      const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "https://x.example/a" }]);

      await expect(
        runShoptetImport({
          config: {
            loginUrl: `${fixture.baseUrl}/admin/`,
            importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
            logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
            user: "manager",
            password: "ZLE-heslo",
          },
          csv,
          expectedRows: 1,
        }),
      ).rejects.toThrow(/prihlásenie/i);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "refuses to upload when the safe-mode radio is missing from the import form (fail-closed)",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo", omitSafeRadio: true });
      fixture.seedPastEntry();
      const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "https://x.example/a" }]);

      await expect(
        runShoptetImport({
          config: {
            loginUrl: `${fixture.baseUrl}/admin/`,
            importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
            logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
            user: "manager",
            password: "tajneheslo",
          },
          csv,
          expectedRows: 1,
        }),
      ).rejects.toThrow(/bezpečn/i);
      // and NOTHING new was uploaded — only the pre-existing seeded entry remains
      expect(fixture.logEntryCount()).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  // „Aplikovať prázdne hodnoty" ako skrytý input s hodnotou 1: bežný import
  // (voľba vypnutá) by inak vymazal každú hodnotu s prázdnou bunkou.
  it(
    "bežný import odmietne formulár, ktorého skryté pole applyEmptyValues posiela 1 (fail-closed)",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo", applyEmptyValuesField: "hidden-on" });
      fixture.seedPastEntry();
      const config = {
        loginUrl: `${fixture.baseUrl}/admin/`,
        importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
        logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
        user: "manager",
        password: "tajneheslo",
      };
      const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "https://x.example/a" }]);

      await expect(runShoptetImport({ config, csv, expectedRows: 1, applyEmptyValues: false })).rejects.toThrow(/applyEmptyValues/);
      expect(fixture.imports()).toEqual([]);
      expect(fixture.logEntryCount()).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "formulár bez poľa applyEmptyValues: vyprázdňovací import sa nespustí, bežný pokračuje s predvolenou vypnutou voľbou",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo", applyEmptyValuesField: "none" });
      fixture.seedPastEntry();
      const config = {
        loginUrl: `${fixture.baseUrl}/admin/`,
        importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
        logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
        user: "manager",
        password: "tajneheslo",
      };
      const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "https://x.example/a" }]);

      await expect(runShoptetImport({ config, csv, expectedRows: 1, applyEmptyValues: true })).rejects.toThrow(/prázdne hodnoty/);
      expect(fixture.imports()).toEqual([]);

      const outcome = await runShoptetImport({ config, csv, expectedRows: 1, applyEmptyValues: false, resultPollRetries: 3, resultPollWaitMs: 100 });
      expect(outcome.ok).toBe(true);
      expect(fixture.imports().map((i) => i.applyEmptyValues)).toEqual([false]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "reports a hard Shoptet abort (no Spracované summary) as ok:false with the error detail surfaced",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo" });
      fixture.seedPastEntry();
      fixture.setOutcome("hard-error");
      const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "https://x.example/a" }]);

      const outcome = await runShoptetImport({
        config: {
          loginUrl: `${fixture.baseUrl}/admin/`,
          importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
          logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
          user: "manager",
          password: "tajneheslo",
        },
        csv,
        expectedRows: 1,
        resultPollRetries: 3,
        resultPollWaitMs: 100,
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.processed).toBeNull();
      expect(outcome.errorDetail).toContain("Data in column code are not unique");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "reports a partial failure (some rows rejected) as ok:false",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo" });
      fixture.seedPastEntry();
      fixture.setOutcome("partial");
      const csv = buildWritebackCsv([
        { code: "A", pairCode: "", internalNote: "https://x.example/a" },
        { code: "B", pairCode: "", internalNote: "https://x.example/b" },
      ]);

      const outcome = await runShoptetImport({
        config: {
          loginUrl: `${fixture.baseUrl}/admin/`,
          importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
          logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
          user: "manager",
          password: "tajneheslo",
        },
        csv,
        expectedRows: 2,
        resultPollRetries: 3,
        resultPollWaitMs: 100,
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.processed).toBe(2);
      expect(outcome.failed).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );
});

// Issue 313: appka's vlastný bežiaci proces spúšťal Chromium PRIAMO v sebe —
// naživo overené (desiatky ráz, striedavo s funkčnými samostatnými pokusmi na
// TOM ISTOM kontajneri), že `.fill()` na prihlasovacie polia v TOMTO
// konkrétnom (dlho bežiacom appka) procese nedrží vyplnenú hodnotu, hoci
// úplne ten istý kód spustený ako čerstvý samostatný proces funguje
// spoľahlivo. `runShoptetImportIsolated` deleguje CELÝ beh (login → import →
// výsledok) do krátko žijúceho DIEŤA procesu (`.claude/rules/shoptet-
// writeback.md`) — tento test dokazuje, že samotná IPC/dieťa-proces
// mechanika funguje end-to-end proti fixture (nikdy proti reálnemu
// Shoptetu), nielen že sa dá príčina obísť na produkcii.
describe("runShoptetImportIsolated (dieťa proces, issue 313)", () => {
  let fixture: ShoptetFixture | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it(
    "prihlási sa, nahrá CSV a potvrdí úspech — rovnaký výsledok ako in-process runShoptetImport, len spustený v dieťa procese",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo" });
      fixture.seedPastEntry();
      const csv = buildWritebackCsv([{ code: "A/S", pairCode: "1", internalNote: "https://dodavatel.example/a" }]);

      const outcome = await runShoptetImportIsolated({
        config: {
          loginUrl: `${fixture.baseUrl}/admin/`,
          importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
          logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
          user: "manager",
          password: "tajneheslo",
        },
        csv,
        expectedRows: 1,
        resultPollRetries: 3,
        resultPollWaitMs: 100,
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.processed).toBe(1);
      expect(outcome.errorDetail).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "propaguje zlyhanie (zlé heslo) späť cez dieťa proces ako odmietnutý promise, nikdy tiché ok:true",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo" });
      fixture.seedPastEntry();
      const csv = buildWritebackCsv([{ code: "A", pairCode: "", internalNote: "https://x.example/a" }]);

      await expect(
        runShoptetImportIsolated({
          config: {
            loginUrl: `${fixture.baseUrl}/admin/`,
            importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
            logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
            user: "manager",
            password: "ZLE-heslo",
          },
          csv,
          expectedRows: 1,
        }),
      ).rejects.toThrow(/prihlásenie/i);
    },
    TEST_TIMEOUT_MS,
  );
});

// Audit prihlasovania 15. 12. 2026: Shoptet zablokoval IP po sérii prihlásení.
// Uložená relácia (`admin-session-store.ts`) musí platiť medzi behmi aj medzi
// dieťa procesmi; nové prihlásenie iba pri vypršanej relácii a najviac jedno
// v limite (nikdy proti reálnemu Shoptetu).
describe("uložená relácia administrácie (audit prihlasovania)", () => {
  let fixture: ShoptetFixture | undefined;
  let sessionDir: string | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
    if (sessionDir !== undefined) await rm(sessionDir, { recursive: true, force: true });
    sessionDir = undefined;
  });

  it(
    "dva behy po sebe (aj v dieťa procesoch) a dva súbežné behy pošlú jedno prihlásenie; po vypršaní hneď ďalšie nepošle",
    async () => {
      fixture = await startShoptetFixture({ user: "manager", password: "tajneheslo" });
      fixture.seedPastEntry();
      sessionDir = await mkdtemp(join(tmpdir(), "shoptet-admin-session-"));
      const config = {
        loginUrl: `${fixture.baseUrl}/admin/`,
        importUrl: `${fixture.baseUrl}/admin/import-produktov/`,
        logUrl: `${fixture.baseUrl}/admin/import-produktov/log/`,
        user: "manager",
        password: "tajneheslo",
        sessionDir,
      };
      const run = (): Promise<{ ok: boolean }> =>
        runShoptetImportIsolated({
          config,
          csv: buildWritebackCsv([{ code: "A/S", pairCode: "1", internalNote: "https://dodavatel.example/a" }]),
          expectedRows: 1,
          resultPollRetries: 3,
          resultPollWaitMs: 100,
        });

      expect((await run()).ok).toBe(true);
      expect((await run()).ok).toBe(true);
      const [a, b] = await Promise.all([run(), run()]);
      expect(a.ok && b.ok).toBe(true);
      expect(fixture.loginCount()).toBe(1);

      fixture.expireSessions();
      await expect(run()).rejects.toThrow(/neposlalo/);
      expect(fixture.loginCount()).toBe(1);
    },
    TEST_TIMEOUT_MS * 3,
  );
});
