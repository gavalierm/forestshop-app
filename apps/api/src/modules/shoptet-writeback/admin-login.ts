import type { Page } from "playwright";
import { log } from "../../logger.js";
import { isShoptetBlockPage, ShoptetBlockedError } from "../shoptet-http/blocked.js";
import { loginRefusal, readLoginLedger, recordLoginAttempt } from "./admin-session-store.js";

/** Zdieľané prihlásenie do Shoptet admina — extrahované z #122's
 * `playwright-import.ts`'s `login()` (issue 123 potrebuje to isté, len na
 * inej nasledujúcej stránke). Žiadna zmena správania #122 — presne ten istý
 * postup, len pod spoločným menom oboch volajúcich. */
export interface AdminLoginConfig {
  readonly loginUrl: string;
  readonly user: string;
  readonly password: string;
  /** Priečinok uloženej relácie a záznamu prihlásení (`admin-session-store.ts`). Bez neho (testy proti fixture) sa nič neukladá ani neobmedzuje. */
  readonly sessionDir?: string;
}

/** Stav poslednej navigácie hlavného rámca. Po presmerovaní platí stav cieľovej stránky. */
export function watchMainFrameStatus(page: Page): () => number | null {
  let status: number | null = null;
  page.on("response", (response) => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) status = response.status();
  });
  return () => status;
}

/**
 * Volá sa, keď relácia po prihlásení nedopadla: otvorená bloková stránka je
 * skutočná príčina, nie chýbajúci prvok. Bez nej by restock nedostal predponu
 * `shoptet_blocked:` a nenaplánoval opakovanie. Blok je len 403 s textom bloku,
 * ten istý text na bežnej stránke (napr. riadok Logu) pauzu nesmie spustiť.
 */
export async function throwIfShoptetBlockPage(page: Page, status: number | null): Promise<void> {
  if (status !== 403) return;
  const html = await page.content().catch((error: unknown) => {
    const rawErrorMessage = error instanceof Error ? error.message : String(error);
    log.warn({ rawErrorMessage }, "shoptet admin: stránku sa po zlyhaní nedalo prečítať");
    return "";
  });
  if (isShoptetBlockPage(status, html)) throw new ShoptetBlockedError("relácia v Shoptet administrácii");
}

/**
 * Chýbajúci prihlasovací formulár sám osebe neznamená platnú reláciu: po sérii
 * prihlásení Shoptet presmeruje na stránku „we-have-registered-a-login-attack-
 * from-your-ip-address…", ktorá formulár tiež nemá. Vráti dôvod, prečo otvorená
 * stránka nie je administrácia; null = je.
 *
 * Zámerne nie `ShoptetBlockedError`: ten by na hodinu zastavil aj exporty
 * objednávok a katalógu, ktorých sa odmietnuté prihlásenie netýka.
 */
function notAdminPageReason(page: Page): string | null {
  const url = page.url();
  if (url.includes("login-attack")) return "Shoptet hlási „login attack“ z tejto IP adresy a prihlásenie nepustí";
  const { pathname } = new URL(url);
  return pathname === "/admin" || pathname.startsWith("/admin/") ? null : `Shoptet namiesto administrácie otvoril ${pathname}`;
}

/**
 * Otvorí /admin/. Keď kontext nesie platnú uloženú reláciu (žiadny
 * prihlasovací formulár), vráti `{ loggedIn: false }` bez prihlásenia. Inak
 * pošle JEDNO prihlásenie, ak ho záznam prihlásení dovolí (`loginRefusal`);
 * odmietnutie vyhodí chybu a nič neposiela. Volajúci po úspechu uloží
 * reláciu (`saveStorageState`).
 */
export async function loginToShoptetAdmin(page: Page, config: AdminLoginConfig, now: () => number = Date.now): Promise<{ readonly loggedIn: boolean }> {
  const response = await page.goto(config.loginUrl, { waitUntil: "domcontentloaded" });
  // issue 598: Shoptet WAF od 21. 10. 2026 každé ráno vráti namiesto
  // prihlasovacej stránky blokovú stránku (403) — bez tejto kontroly to padalo
  // až o 30 s neskôr na nezrozumiteľnom „locator.fill: Timeout … E-mail".
  // Chyba sa k rodičovi dostáva cez IPC len ako TEXT správy, preto ju
  // `isShoptetBlockedError` (`shoptet-http/blocked.ts`) rozpozná podľa predpony.
  // Blok, čo začne až uprostred relácie, rieši `throwIfShoptetBlockPage`.
  if (response !== null && response.status() === 403) {
    const body = await response.text().catch((error: unknown) => {
      const rawErrorMessage = error instanceof Error ? error.message : String(error);
      log.warn({ rawErrorMessage }, "shoptet admin: telo 403 prihlasovacej stránky sa nedalo prečítať");
      return "";
    });
    if (isShoptetBlockPage(403, body)) throw new ShoptetBlockedError("prihlásenie do Shoptet administrácie");
  }
  const notAdmin = notAdminPageReason(page);
  if (notAdmin !== null) throw new Error(`Prihlásenie do Shoptetu sa neposlalo: ${notAdmin}`);
  if ((await page.getByPlaceholder("E-mail").count()) === 0) {
    log.info("shoptet admin: uložená relácia platí, bez prihlásenia");
    return { loggedIn: false };
  }
  if (config.sessionDir !== undefined) {
    const refusal = loginRefusal(await readLoginLedger(config.sessionDir), now());
    if (refusal !== null) throw new Error(`Prihlásenie do Shoptetu sa neposlalo: ${refusal}`);
    // Zapísať PRED odoslaním: pokus, po ktorom beh spadne (timeout, pád
    // prehliadača), alebo priečinok, do ktorého sa nedá písať, by inak limit obišli.
    await recordLoginAttempt(config.sessionDir, true, now());
  }
  await page.getByPlaceholder("E-mail").fill(config.user);
  await page.getByPlaceholder("Vaše heslo").fill(config.password);
  await page.getByRole("button", { name: "Prihlásenie" }).click();
  await page.waitForLoadState("networkidle");
  // NIKDY substring na URL ("/login") — reálny Shoptet login pre tento obchod
  // je na `${adminBaseUrl}/admin/` a úspešné prihlásenie sa vráti na TÚ ISTÚ
  // URL (overené naživo pri návrhu #122). Jediný spoľahlivý signál zlyhania
  // je, že prihlasovací formulár je STÁLE na stránke.
  const rejected = notAdminPageReason(page);
  const formStillVisible = (await page.getByPlaceholder("E-mail").count()) > 0;
  if (rejected !== null || formStillVisible) {
    const reason = rejected ?? "prihlasovací formulár stále viditeľný";
    if (config.sessionDir !== undefined) await recordLoginAttempt(config.sessionDir, false, now(), reason);
    throw new Error(`Prihlásenie do Shoptetu zlyhalo (${reason})${rejected === null ? " — over SHOPTET_ADMIN_USER/PASSWORD" : ""}`);
  }
  log.info("shoptet admin: nové prihlásenie");
  return { loggedIn: true };
}
