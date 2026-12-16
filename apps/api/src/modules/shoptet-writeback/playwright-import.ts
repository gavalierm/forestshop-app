import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { log } from "../../logger.js";
import { loginToShoptetAdmin, throwIfShoptetBlockPage, watchMainFrameStatus } from "./admin-login.js";
import { readStorageState, saveStorageState } from "./admin-session-store.js";
import { guardShoptetAdminSession } from "../shoptet-http/backoff.js";
import { noteShoptetAdminSession } from "../shoptet-http/request-tally.js";
import { runInChildProcess } from "./child-runner.js";
import type { ShoptetImportConfig } from "./config.js";
import { entryKey, hasLogEntries, parseImportLog, pickResultRow, resultExitCode } from "./log-attribution.js";

/**
 * Playwright automatizácia hromadného CSV importu do Shoptetu — port zo
 * sesterského `parovanie_produktov`'s `scripts/shoptet_import.py`
 * (`_login`/`_goto_import`/`_ensure_safe_settings`/`_do_import`/
 * `_read_result`), ktorý má tento presný postup overený naživo. Nikdy sa
 * nespolieha na to, že klik "prešiel" — bezpečné nastavenia (režim
 * "Nemeniť mimo súboru", "Zmeniť URL podľa názvu" VYPNUTÉ, "Povoliť import
 * prázdnych hodnôt" presne podľa `applyEmptyValues`) sa VŽDY čítajú
 * READ-BACK po nastavení, a výsledok importu sa vždy overuje z Logu, nikdy
 * len z toho, že formulár sa odoslal bez chyby.
 */

const SAFE_RADIO_NAME = "Nemeniť produkty a varianty, ktoré nie sú obsiahnuté v importovanom súbore.";
const URL_BY_NAME_CHECKBOX = "Zmeňte adresu URL produktu podľa názvu produktu.";
// Voľba „aplikovať prázdne hodnoty" — formulárové pole `applyEmptyValues`
// (posiela ho aj skill obchodu pri importe cez HTTP, „1"/„0"; predvolene
// vypnutá). Popisok v admine je podľa kódu stránky „Povoliť import prázdnych
// hodnôt"; NAŽIVO cez Playwright NEOVERENÉ — preto sa hľadá podľa mena poľa
// ALEBO podľa popisku.
const APPLY_EMPTY_VALUES_LABEL = /prázdnych hodnôt/i;
const APPLY_EMPTY_VALUES_FIELD = "applyEmptyValues";
// Hodnoty poľa, ktoré znamenajú „vypnuté" (skill obchodu posiela „0").
const APPLY_EMPTY_VALUES_OFF = new Set(["", "0", "false", "off", "no"]);

export interface RunShoptetImportOptions {
  readonly config: ShoptetImportConfig;
  readonly csv: Buffer;
  readonly expectedRows: number;
  /** Voľba „aplikovať prázdne hodnoty" (prázdna bunka hodnotu VYMAŽE). Len
   * vyprázdňovací import `buildClearAvailabilityCsv` (code + jedno pole
   * dostupnosti); inak vždy vypnutá. */
  readonly applyEmptyValues?: boolean;
  readonly headless?: boolean;
  readonly executablePath?: string;
  readonly resultPollRetries?: number;
  readonly resultPollWaitMs?: number;
}

export interface ShoptetImportOutcome {
  readonly ok: boolean;
  readonly processed: number | null;
  readonly updated: number | null;
  readonly failed: number | null;
  readonly errorDetail: string | null;
  readonly rawResultText: string | null;
}

/** Alpine-friendly default: apk-installed `chromium` v produkčnom image
 * (Dockerfile) namiesto Playwright's vlastného (glibc-only) stiahnutého
 * binárky, ktorá na musl-libc Alpine nikdy nenaštartuje. Mimo produkčného
 * obrazu (CI/lokálny dev, Ubuntu) žiadna z týchto ciest neexistuje →
 * `undefined` → Playwright použije svoj vlastný bežne nainštalovaný
 * chromium (`playwright install chromium`). */
export function resolveChromiumExecutablePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env["CHROMIUM_EXECUTABLE_PATH"];
  if (override !== undefined && override !== "") return override;
  for (const candidate of ["/usr/bin/chromium-browser", "/usr/bin/chromium"]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Text obsahu KAŽDÉHO `<tr>` na stránke, zbalený whitespace — cez Playwright's
 * vlastné (typované) `locator().allTextContents()`, nikdy `page.evaluate()`
 * s priamym `document` odkazom (apps/api's tsconfig nemá DOM lib — je to
 * Node backend, nie browser kód — `.claude/rules/testing.md`'s poznámka o
 * `apps/web/tests/e2e/tsconfig.json`'s DOM libu platí LEN pre e2e testy, nie
 * pre backend automatizáciu ako túto). */
async function rowTexts(page: Page): Promise<string[]> {
  const raw = await page.locator("tr").allTextContents();
  return raw.map((t) => t.replace(/\s+/g, " ").trim());
}

async function captureBaseline(page: Page, config: ShoptetImportConfig): Promise<string | null> {
  await page.goto(config.logUrl, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle");
  return pickResultRow(await rowTexts(page), { baseline: null, expectedRows: null });
}

async function ensureSafeSettings(page: Page, applyEmptyValues: boolean): Promise<void> {
  const safeRadio = page.getByRole("radio", { name: SAFE_RADIO_NAME });
  if ((await safeRadio.count()) === 0) {
    throw new Error(`Nenašiel som voľbu bezpečného režimu importu ("${SAFE_RADIO_NAME}") — neimportujem`);
  }
  await safeRadio.check();
  const urlByName = page.getByRole("checkbox", { name: URL_BY_NAME_CHECKBOX });
  if ((await urlByName.count()) > 0 && (await urlByName.isChecked())) {
    await urlByName.uncheck();
  }
  if (!(await safeRadio.isChecked())) {
    throw new Error("Bezpečný režim 'Nemeniť produkty mimo súboru' sa nepodarilo nastaviť — neimportujem");
  }
  if ((await urlByName.count()) > 0 && (await urlByName.isChecked())) {
    throw new Error("'Zmeniť URL podľa názvu' ostáva zapnuté — neimportujem");
  }
  await ensureApplyEmptyValues(page, applyEmptyValues);
}

/**
 * „Aplikovať prázdne hodnoty" presne podľa `wanted`, overené read-back PRED
 * odoslaním (fail-closed). Zapnutá voľba vymaže KAŽDÚ hodnotu, ktorej bunka je
 * v súbore prázdna — pri bežnom importe nesmie byť nikdy.
 *  - Zaškrtávacie pole (podľa popisku alebo mena `applyEmptyValues`) sa
 *    nastaví a overí; viac takých polí = neimportovať.
 *  - Iné pole s menom `applyEmptyValues` (skrytý input, select, zvolený
 *    prepínač) sa nedá spoľahlivo nastaviť, ale jeho odosielaná hodnota sa
 *    prečíta: pri `wanted` false musí znamenať „vypnuté", inak sa import
 *    nespustí.
 *  - Keď sa má voľba zapnúť a zaškrtávacie pole chýba, import sa nespustí
 *    (prázdne bunky by sa ticho ignorovali).
 *  - Keď sa má vypnúť a formulár pole s týmto menom vôbec nemá, posiela sa
 *    predvolená hodnota Shoptetu (vypnutá) — rovnako ako pri „Zmeniť URL
 *    podľa názvu"; zaloguje sa, lebo to nie je overené read-back.
 */
async function ensureApplyEmptyValues(page: Page, wanted: boolean): Promise<void> {
  const applyEmpty = page
    .getByRole("checkbox", { name: APPLY_EMPTY_VALUES_LABEL })
    .or(page.locator(`input[type="checkbox"][name="${APPLY_EMPTY_VALUES_FIELD}"]`));
  const count = await applyEmpty.count();
  if (count > 1) {
    throw new Error("Voľba 'aplikovať prázdne hodnoty' je vo formulári viackrát — neimportujem");
  }
  // Iné polia s tým istým menom — pri prepínači (radio) sa odošle len zvolený.
  const otherFields = page.locator(
    `[name="${APPLY_EMPTY_VALUES_FIELD}"]:not([type="checkbox"]):not([type="radio"]), input[type="radio"][name="${APPLY_EMPTY_VALUES_FIELD}"]:checked`,
  );
  const otherCount = await otherFields.count();
  if (!wanted) {
    for (let i = 0; i < otherCount; i += 1) {
      const value = await otherFields.nth(i).inputValue();
      if (!APPLY_EMPTY_VALUES_OFF.has(value.trim().toLowerCase())) {
        throw new Error(`Pole '${APPLY_EMPTY_VALUES_FIELD}' vo formulári posiela „${value}" (aplikovať prázdne hodnoty) — neimportujem`);
      }
    }
  }
  if (count === 0) {
    if (wanted) throw new Error("Nenašiel som voľbu 'aplikovať prázdne hodnoty' — vyprázdňovací import nespúšťam");
    if (otherCount === 0) {
      log.warn("shoptet import: voľba 'aplikovať prázdne hodnoty' vo formulári nie je — pokračujem s predvolenou (vypnutou) hodnotou Shoptetu");
    }
    return;
  }
  if ((await applyEmpty.isChecked()) !== wanted) {
    if (wanted) await applyEmpty.check();
    else await applyEmpty.uncheck();
  }
  if ((await applyEmpty.isChecked()) !== wanted) {
    throw new Error(
      wanted
        ? "Voľbu 'aplikovať prázdne hodnoty' sa nepodarilo zapnúť — neimportujem"
        : "'Aplikovať prázdne hodnoty' ostáva zapnuté — neimportujem",
    );
  }
}

async function pollForResult(
  page: Page,
  config: ShoptetImportConfig,
  baseline: string | null,
  expectedRows: number,
  retries: number,
  waitMs: number,
): Promise<string | null> {
  const seen = new Set<string>();
  let verdict: string | null = null;
  let verdictIsReal = false;
  for (let attempt = 0; attempt < retries; attempt++) {
    const texts = await rowTexts(page);
    const row = pickResultRow(texts, { baseline, expectedRows });
    // entryKey (nie surový text riadku) — Shoptetov '#id' zostáva stabilný
    // naprieč čítaniami, ale surový text vie tikať (relatívny čas), čo by
    // "settle" kontrolu nižšie (seen.size !== 1) nechalo nikdy zjednotiť sa
    // (parovanie_produktov's _read_result má rovnaký dôvod pre _entry_key).
    if (row !== null) seen.add(entryKey(row));
    if (hasLogEntries(texts)) {
      verdict = row;
      verdictIsReal = true;
    }
    if (attempt < retries - 1) {
      await page.waitForTimeout(waitMs);
      await page.goto(config.logUrl, { waitUntil: "networkidle" });
    }
  }
  if (!verdictIsReal || verdict === null || seen.size !== 1) return null;
  return verdict;
}

/**
 * Spustí celý beh: prihlásenie → baseline → nahratie CSV → over bezpečné
 * nastavenia → spustenie importu → čítanie výsledku z Logu (baseline +
 * expectedRows atribúcia, `log-attribution.ts`). Vyhodí, keď sa NEDÁ ani
 * prihlásiť/nájsť formulár (fail-loud, nič sa neposlalo); vráti
 * `ok: false` s vysvetlením, keď sa CSV odoslalo, ale výsledok nemožno
 * potvrdiť ako úspech (nejednoznačné/zlyhané/nečitateľné).
 */
export async function runShoptetImport(options: RunShoptetImportOptions): Promise<ShoptetImportOutcome> {
  const { config, csv, expectedRows } = options;
  const executablePath = options.executablePath ?? resolveChromiumExecutablePath();
  let browser: Browser | undefined;
  let checkBlockPage: (() => Promise<void>) | undefined;
  const tmpDir = await mkdtemp(join(tmpdir(), "shoptet-writeback-"));
  const csvPath = join(tmpDir, "import.csv");
  try {
    await writeFile(csvPath, csv);
    browser = await chromium.launch({
      headless: options.headless ?? true,
      ...(executablePath === undefined ? {} : { executablePath }),
      // --no-sandbox/--disable-setuid-sandbox: bežíme ako non-root `node` v
      // kontajneri bez extra capabilities, Chromiov sandbox by inak zlyhal na
      // štarte. --disable-dev-shm-usage: kontajnerov malý /dev/shm by inak
      // Chromium prehltol pri väčších stránkach. --disable-gpu: žiadny GPU v
      // kontajneri — overené naživo proti apk-nainštalovanému Alpine
      // chromiu pri návrhu #122 (bez tejto vlajky Chromium chrlí neškodné,
      // ale hlučné ANGLE/Vulkan chybové riadky do stderr).
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
    const storageState = await readStorageState(config.sessionDir);
    const context = await browser.newContext({ acceptDownloads: false, ...(storageState === undefined ? {} : { storageState }) });
    const page = await context.newPage();
    const navigationStatus = watchMainFrameStatus(page);
    checkBlockPage = () => throwIfShoptetBlockPage(page, navigationStatus());

    await loginToShoptetAdmin(page, config);
    await saveStorageState(context, config.sessionDir);
    const baseline = await captureBaseline(page, config);
    log.info({ baseline: baseline === null ? null : "prítomný" }, "shoptet write-back: baseline Logu zachytený");

    await page.goto(config.importUrl, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle");
    const fileInput = page.locator('input[type="file"][name="file"]');
    if ((await fileInput.count()) === 0) {
      throw new Error(`Nenašiel som import formulár (file input) na ${page.url()}`);
    }
    // Priame `setInputFiles` na skrytý `<input>` NESTAČÍ — Shoptetov widget
    // (React) drží "súbor vybraný" stav sám v sebe, naviazaný na natívny
    // file-chooser dialóg spustený VIDITEĽNÝM tlačidlom "Vyberte súbor", nie
    // na `change` event skrytého inputu (rovnaké zistenie ako sesterský
    // `scripts/shoptet_import.py`'s `_do_import`: "Shoptet widget inak súbor
    // nezaregistruje" — overené naživo pri návrhu #122: priamy
    // `setInputFiles` nechal formulár tichoodmietnuť odoslanie, `buttonImport`
    // klik nikdy nenavigoval na Log). Port toho istého postupu: počkaj na
    // `filechooser` event VYVOLANÝ klikom na viditeľné tlačidlo, súbor nastav
    // na ZACHYTENÝ chooser objekt.
    const fileChooserPromise = page.waitForEvent("filechooser");
    await page.locator('button:has-text("Vyberte súbor")').first().click();
    const fileChooser = await fileChooserPromise;
    await fileChooser.setFiles(csvPath);
    await ensureSafeSettings(page, options.applyEmptyValues ?? false);

    await page.getByTestId("buttonImport").click();
    await page.waitForURL(/import-produktov\/log/, { timeout: 120_000 });
    await page.waitForLoadState("networkidle");

    const resultText = await pollForResult(
      page,
      config,
      baseline,
      expectedRows,
      options.resultPollRetries ?? 6,
      options.resultPollWaitMs ?? 2000,
    );
    // Bloková stránka v Logu nespadne, len nemá riadky a výsledok je `null`.
    if (resultText === null) await checkBlockPage();
    const parsed = parseImportLog(resultText);
    const ok = resultText !== null && resultExitCode(parsed) === 0;
    log.info(
      { ok, processed: parsed.processed, updated: parsed.updated, failed: parsed.failed },
      "shoptet write-back: výsledok importu prečítaný",
    );
    return { ok, processed: parsed.processed, updated: parsed.updated, failed: parsed.failed, errorDetail: parsed.errorDetail, rawResultText: resultText };
  } catch (error) {
    await checkBlockPage?.();
    throw error;
  } finally {
    await browser?.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
}

/** Cez IPC ide `csv` ako base64 reťazec (`ImportWorkerInput`), nikdy priamo
 * ako `Buffer` — naživo overené (issue 313), že Node's `fork()` "advanced"
 * serializácia posiela `Buffer` na druhú stranu ako obyčajný `Object`, nie
 * ako skutočnú `Buffer` inštanciu, čo `writeFile(csvPath, csv)` vnútri
 * `runShoptetImport` odmietne ("data argument must be ... Buffer"). Base64
 * reťazec je jednoznačný a prenosný nezávisle od serializačných detailov. */
export interface ImportWorkerInput extends Omit<RunShoptetImportOptions, "csv"> {
  readonly csvBase64: string;
}

/**
 * Issue 313: rovnaké API/výsledok ako `runShoptetImport`, ale beh sa
 * deleguje do izolovaného dieťa procesu (`child-runner.ts`) — appka's
 * vlastný bežiaci proces už Chromium sám nespúšťa. Toto je funkcia, ktorú
 * majú volať PRODUKČNÍ volajúci (`run-writeback.ts`, `restock/run.ts`);
 * `runShoptetImport` samotné zostáva exportované pre testy proti fixture
 * (aj pre `import-worker.ts`, ktorý ho spúšťa VNÚTRI dieťa procesu).
 */
export function runShoptetImportIsolated(options: RunShoptetImportOptions): Promise<ShoptetImportOutcome> {
  const { csv, ...rest } = options;
  // issue 598: počet relácií do administrácie → `job_run.detail` (beží v dieťa
  // procese, takže jednotlivé požiadavky prehliadača tu nevidno).
  // Pauza po bloku (`backoff.ts`) sa stráži tu v rodičovi, dieťa proces ju nevidí.
  return guardShoptetAdminSession("CSV import do administrácie", () => {
    noteShoptetAdminSession();
    const input: ImportWorkerInput = { ...rest, csvBase64: csv.toString("base64") };
    return runInChildProcess(new URL("./import-worker.js", import.meta.url), input);
  });
}
