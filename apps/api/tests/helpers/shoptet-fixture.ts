import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";

/**
 * Falošný Shoptet — imituje LEN tvar, ktorý `playwright-import.ts` naozaj
 * ovláda (prihlásenie, import formulár, Log), aby sa dala overiť CELÁ
 * automatizácia reálnym Chromiom bez toho, aby sa čokoľvek nahralo do
 * skutočného Shoptetu (issue 122's testová požiadavka). Tvar stránok/
 * selektorov zodpovedá SKUTOČNÉMU Shoptet adminu overenému naživo pri
 * návrhu tohto ticketu (login page = "/admin/", žiadny presmerovací
 * URL-rozdiel medzi úspechom/neúspechom — preto `playwright-import.ts`
 * kontroluje PRÍTOMNOSŤ prihlasovacieho formulára, nie URL substring).
 */

const SAFE_RADIO_LABEL = "Nemeniť produkty a varianty, ktoré nie sú obsiahnuté v importovanom súbore.";
const URL_BY_NAME_LABEL = "Zmeňte adresu URL produktu podľa názvu produktu.";
// Pole `applyEmptyValues` (tak ho posiela aj skill obchodu pri importe cez
// HTTP); popisok podľa kódu stránky importu Shoptetu, naživo cez Playwright
// neoverený. Predvolene vypnuté ako v Shoptete.
const APPLY_EMPTY_VALUES_LABEL = "Povoliť import prázdnych hodnôt";
const COOKIE_NAME = "sid";

export type FixtureOutcomeMode = "success" | "partial" | "hard-error";

export interface ShoptetFixtureOptions {
  readonly user: string;
  readonly password: string;
  /** Import formulár VYNECHÁ bezpečný radio — na overenie, že
   * `playwright-import.ts` odmietne pokračovať namiesto tichého importu bez
   * neho (fail-closed). */
  readonly omitSafeRadio?: boolean;
  /** issue 598: KAŽDÁ požiadavka dostane 403 so SKUTOČNOU blokovou stránkou
   * Shoptetu (WAF „Access temporarily blocked", fixtúra stiahnutá z
   * forestshop.sk 25. 10. 2026) — presne to, čo od 21. 10. 2026 dostáva
   * server FClaude každé ráno namiesto prihlasovacej stránky. */
  readonly blocked?: boolean;
  /** issue 598: prihlásenie prejde, ale stránky importu a Logu dostanú blokovú
   * stránku — blok, ktorý začal až uprostred relácie. */
  readonly blockedAfterLogin?: boolean;
  /** issue 598: po odoslaní importu dostane Log blokovú stránku (blok počas čítania výsledku). */
  readonly blockedAfterImport?: boolean;
  /** issue 598: stránka importu so stavom 200 obsahuje text blokovej stránky, ale formulár chýba. */
  readonly importPageMentionsBlockText?: boolean;
  /** Tvar poľa `applyEmptyValues` vo formulári importu: zaškrtávacie pole
   * (predvolené), žiadne, alebo skrytý input s hodnotou „1"/„0" (presný tvar
   * v skutočnom admine naživo cez Playwright neoverený). */
  readonly applyEmptyValuesField?: "checkbox" | "none" | "hidden-on" | "hidden-off";
}

/** Jeden odoslaný import — CSV a stav voľby „aplikovať prázdne hodnoty". */
export interface FixtureImport {
  readonly csv: string;
  readonly applyEmptyValues: boolean;
}

// Skutočná adresa začína rovnako (blok IP z 15. 12. 2026), koniec so samotnou IP je vynechaný.
const LOGIN_ATTACK_PATH = "/we-have-registered-a-login-attack-from-your-ip-address/";

export interface ShoptetFixture {
  readonly baseUrl: string;
  /** Odoslané importy v poradí (rozhodnutie majiteľa 5. 12. 2026: voľbu
   * prázdnych hodnôt smie mať zapnutú iba vyprázdňovací import). */
  readonly imports: () => readonly FixtureImport[];
  setOutcome(mode: FixtureOutcomeMode): void;
  readonly logEntryCount: () => number;
  /** Audit prihlasovania 15. 12. 2026: počet odoslaných prihlásení (POST /admin/do-login). */
  readonly loginCount: () => number;
  /** `/admin/` presmeruje na stránku „login attack" (stav 200, bez prihlasovacieho formulára): hneď, alebo až po odoslaní prihlásenia. */
  showLoginAttackPage(when: "always" | "after-login" | "never"): void;
  /** Odoslané prihlásenie nikdy nedostane odpoveď (server spadne uprostred). */
  dropLoginResponse(): void;
  /** Zneplatní všetky relácie (ako vypršaná session na strane Shoptetu). */
  expireSessions(): void;
  /** Seeds ONE pre-existing Log entry, as if a previous import already ran —
   * a real Shoptet instance's Log is NEVER empty (this shop's own Log is
   * already past #12000, confirmed live at #122's design), so every real
   * write-back run captures a NON-NULL baseline. `pickResultRow`
   * (log-attribution.ts) deliberately fail-closes on a null baseline (a
   * genuinely unreadable Log page) — tests exercise the real, common path by
   * seeding this, matching production instead of the never-happens "log
   * truly empty" edge case. */
  seedPastEntry(): void;
  /** issue 387 E7: makes the NEXT import attempt's `/admin/import-produktov/`
   * page render WITHOUT the safe-mode radio — one-shot (consumed on the next
   * `GET`, then reverts to normal), so `ensureSafeSettings` (`playwright-
   * import.ts`) throws (a genuine HARD failure, not a soft `{ok:false}` Log
   * result) on that ONE attempt only. Lets a test prove that a hard failure
   * in ONE of two sequential import calls (`run-writeback-sequence.ts`) does
   * NOT prevent the OTHER from being genuinely attempted — a static
   * `omitSafeRadio` (constructor option, above) would trip on EVERY attempt
   * against the same fixture, making the two calls indistinguishable. */
  failNextImportFormOnce(): void;
  /** issue 465: reálny Shoptet import hlási `Zlyhanie variantov: 1` (soft
   * partial → `run-writeback.ts` `!outcome.ok` → nič sa neoznačí), keď nahrané
   * CSV obsahuje `code` produktu/variantu, ktorý už v Shoptete NEEXISTUJE
   * (variant odstránený). Globálny `setOutcome("partial")` to nevie vyjadriť
   * per-kódovo — a práve „dávka padne KVÔLI mŕtvemu kódu, zdravý súrodenec
   * ostane nezapísaný" je jadro tohto ticketu. Nastaví, že KAŽDÝ import,
   * ktorého CSV obsahuje `code`, dopadne `partial`; keď kód v CSV nie je
   * (oprava ho odfiltrovala), import prejde normálne. */
  failImportWhenCsvContainsCode(code: string): void;
  /** Text každého nahraného CSV v poradí nahrania (s BOM) — na overenie hlavičky. */
  readonly uploadedCsvs: () => readonly string[];
  close(): Promise<void>;
}

function loginPage(failed: boolean): string {
  return `<!doctype html><html><body>
    ${failed ? "<p>Nesprávne prihlasovacie údaje</p>" : ""}
    <form method="post" action="/admin/do-login">
      <input placeholder="E-mail" name="email" />
      <input placeholder="Vaše heslo" name="password" type="password" />
      <button type="submit">Prihlásenie</button>
    </form>
  </body></html>`;
}

function dashboardPage(): string {
  return `<!doctype html><html><body><h1>Nástenka</h1></body></html>`;
}

const APPLY_EMPTY_VALUES_FIELDS: Readonly<Record<NonNullable<ShoptetFixtureOptions["applyEmptyValuesField"]>, string>> = {
  checkbox: `<label><input type="checkbox" name="applyEmptyValues" value="1" />${APPLY_EMPTY_VALUES_LABEL}</label>`,
  none: "",
  "hidden-on": '<input type="hidden" name="applyEmptyValues" value="1" />',
  "hidden-off": '<input type="hidden" name="applyEmptyValues" value="0" />',
};

function importPage(omitSafeRadio: boolean, applyEmptyValuesField: NonNullable<ShoptetFixtureOptions["applyEmptyValuesField"]> = "checkbox"): string {
  const radio = omitSafeRadio
    ? ""
    : `<label><input type="radio" name="mode" value="safe" />${SAFE_RADIO_LABEL}</label>`;
  // Skrytý file input + viditeľné tlačidlo, ktoré ho programovo "kliká" —
  // rovnaký tvar ako reálny Shoptet (overené naživo pri návrhu #122: input
  // má `hidden`, viditeľné je len tlačidlo "Vyberte súbor"; `playwright-
  // import.ts` preto musí ísť cez `filechooser` event, nikdy priamy
  // `setInputFiles` na skrytý input).
  return `<!doctype html><html><body>
    <form method="post" action="/admin/import-produktov/do-import" enctype="multipart/form-data">
      <input type="file" name="file" id="fileInput" hidden />
      <button type="button" onclick="document.getElementById('fileInput').click()">Vyberte súbor</button>
      ${radio}
      <label><input type="checkbox" name="urlByName" />${URL_BY_NAME_LABEL}</label>
      ${APPLY_EMPTY_VALUES_FIELDS[applyEmptyValuesField]}
      <button type="submit" data-testid="buttonImport">Importovať</button>
    </form>
  </body></html>`;
}

function logPage(entries: readonly string[]): string {
  const rows = entries.map((e) => `<tr><td>${e}</td></tr>`).join("");
  return `<!doctype html><html><body><table><tr><td>Dátum</td><td>Výsledok</td></tr>${rows}</table></body></html>`;
}

function countCsvDataRows(csvText: string): number {
  // strip BOM, split CRLF/LF, drop header + trailing empty line
  const withoutBom = csvText.replace(/^\uFEFF/, "");
  return withoutBom.split(/\r?\n/).filter((l) => l.length > 0).length - 1;
}

export async function startShoptetFixture(options: ShoptetFixtureOptions): Promise<ShoptetFixture> {
  const app = new Hono();
  let entries: string[] = [];
  let logins = 0;
  let sessionGeneration = 0;
  let loginAttack: "always" | "after-login" | "never" = "never";
  let dropLogin = false;
  const validSession = (cookie: string | undefined): boolean => cookie === `ok${String(sessionGeneration)}`;
  let nextId = 100;
  let outcome: FixtureOutcomeMode = "success";
  let failNextImportForm = false; // issue 387 E7 — one-shot, see failNextImportFormOnce() below
  let rejectCodeInCsv: string | null = null; // issue 465 — see failImportWhenCsvContainsCode() below
  const imports: FixtureImport[] = [];
  const uploaded: string[] = [];

  if (options.blocked === true) {
    const blockPage = readFileSync(new URL("../../src/modules/shoptet-http/fixtures/shoptet-block-page.html", import.meta.url), "utf8");
    app.use("*", (c) => Promise.resolve(c.html(blockPage, 403)));
  }

  if (options.blockedAfterLogin === true) {
    const blockPage = readFileSync(new URL("../../src/modules/shoptet-http/fixtures/shoptet-block-page.html", import.meta.url), "utf8");
    app.use("/admin/import-produktov/*", (c) => Promise.resolve(c.html(blockPage, 403)));
  }

  let importSubmitted = false;
  if (options.blockedAfterImport === true) {
    const blockPage = readFileSync(new URL("../../src/modules/shoptet-http/fixtures/shoptet-block-page.html", import.meta.url), "utf8");
    app.use("/admin/import-produktov/log/*", async (c, next) => {
      if (importSubmitted) return c.html(blockPage, 403);
      await next();
      return undefined;
    });
  }
  if (options.importPageMentionsBlockText === true) {
    app.get("/admin/import-produktov/", (c) => c.html("<html><body><p>Access temporarily blocked</p></body></html>"));
  }

  app.get("/admin/", (c) => {
    const cookie = getCookie(c, COOKIE_NAME);
    if (loginAttack === "always" || (loginAttack === "after-login" && logins > 0)) return c.redirect(LOGIN_ATTACK_PATH, 302);
    return c.html(validSession(cookie) ? dashboardPage() : loginPage(false));
  });

  app.get(LOGIN_ATTACK_PATH, (c) => c.html("<html><body><h1>We have registered a login attack from your IP address</h1></body></html>"));

  app.post("/admin/do-login", async (c) => {
    logins += 1;
    if (dropLogin) return new Promise<Response>(() => undefined);
    const body = await c.req.parseBody();
    const email = body["email"];
    const password = body["password"];
    if (email === options.user && password === options.password) {
      setCookie(c, COOKIE_NAME, `ok${String(sessionGeneration)}`, { httpOnly: true, path: "/" });
      return c.redirect("/admin/", 303);
    }
    return c.redirect("/admin/", 303);
  });

  app.get("/admin/import-produktov/", (c) => {
    if (!validSession(getCookie(c, COOKIE_NAME))) return c.redirect("/admin/", 303);
    if (failNextImportForm) {
      failNextImportForm = false; // one-shot — consumed, next request is normal again
      return c.html(importPage(true, options.applyEmptyValuesField));
    }
    return c.html(importPage(options.omitSafeRadio ?? false, options.applyEmptyValuesField));
  });

  app.get("/admin/import-produktov/log/", (c) => {
    if (!validSession(getCookie(c, COOKIE_NAME))) return c.redirect("/admin/", 303);
    return c.html(logPage(entries));
  });

  app.post("/admin/import-produktov/do-import", async (c) => {
    importSubmitted = true;
    if (!validSession(getCookie(c, COOKIE_NAME))) return c.redirect("/admin/", 303);
    const body = await c.req.parseBody();
    const file = body["file"];
    const text = file instanceof File ? await file.text() : "";
    imports.push({ csv: text.replace(/^\uFEFF/, ""), applyEmptyValues: body["applyEmptyValues"] === "1" });
    uploaded.push(text);
    const rowCount = countCsvDataRows(text);
    const id = nextId;
    nextId += 1;
    const date = "01.08.2026 10:00";
    // issue 465: mŕtvy kód (variant odstránený zo Shoptetu) prítomný v CSV →
    // reálny Shoptet import hlási failed:1 nad celou dávkou (soft partial).
    const effectiveOutcome: FixtureOutcomeMode =
      rejectCodeInCsv !== null && text.includes(rejectCodeInCsv) ? "partial" : outcome;
    let resultText: string;
    if (effectiveOutcome === "success") {
      resultText = `Spracované: ${String(rowCount)}. Upravené: ${String(rowCount)}. Zlyhanie variantov: 0.`;
    } else if (effectiveOutcome === "partial") {
      resultText = `Spracované: ${String(rowCount)}. Upravené: ${String(rowCount - 1)}. Zlyhanie variantov: 1.`;
    } else {
      resultText = "Chyba | Číslo riadku: 2 - Data in column code are not unique";
    }
    entries = [`#${String(id)} ${date} ${resultText}`, ...entries];
    return c.redirect("/admin/import-produktov/log/", 303);
  });

  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => {
      resolve(s as unknown as import("node:http").Server);
    });
  });
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    imports: () => imports,
    setOutcome: (mode) => {
      outcome = mode;
    },
    logEntryCount: () => entries.length,
    loginCount: () => logins,
    showLoginAttackPage: (when) => {
      loginAttack = when;
    },
    dropLoginResponse: () => {
      dropLogin = true;
    },
    expireSessions: () => {
      sessionGeneration += 1;
    },
    seedPastEntry: () => {
      const id = nextId;
      nextId += 1;
      entries = [`#${String(id)} 01.08.2026 09:00 Spracované: 9. Upravené: 9. Zlyhanie variantov: 0.`, ...entries];
    },
    failNextImportFormOnce: () => {
      failNextImportForm = true;
    },
    failImportWhenCsvContainsCode: (code) => {
      rejectCodeInCsv = code;
    },
    uploadedCsvs: () => [...uploaded],
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}
