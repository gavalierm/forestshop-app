// issue 598: spoločná ochranná pauza po bloku Shoptetu. Bez nej počas bloku
// chodili na forestshop.sk ďalej všetky úlohy (orders-import každých 15 min,
// katalóg, restock), čo blok mohlo predlžovať. Po skutočnej blokovej stránke
// nejde 60 min na e-shop žiadna požiadavka ani Playwright relácia. Pauzu
// nastaví iba SKUTOČNÁ odpoveď Shoptetu, odmietnutie počas pauzy ju nepredĺži,
// takže prvá úloha po uplynutí pauzy zistí, či blok ešte trvá.
//
// Stav je zámerne len v pamäti procesu: reštart stojí najviac jednu požiadavku
// navyše a tá pauzu hneď obnoví.

import { isShoptetBlockedError, ShoptetBlockedError } from "./blocked.js";
import { noteShoptetAdminSessionBlocked } from "./request-tally.js";

export const SHOPTET_BLOCK_BACKOFF_MS = 60 * 60 * 1000;

let backoffUntilMs: number | null = null;

export function noteShoptetBlocked(): void {
  backoffUntilMs = Date.now() + SHOPTET_BLOCK_BACKOFF_MS;
}

export function isShoptetBackoffActive(): boolean {
  return backoffUntilMs !== null && Date.now() < backoffUntilMs;
}

/** Iba pre testy: stav žije v module, testy v jednom súbore by sa ovplyvňovali. */
export function resetShoptetBackoff(): void {
  backoffUntilMs = null;
}

export function backoffRejection(context: string): ShoptetBlockedError {
  return new ShoptetBlockedError(context, { notSent: true });
}

// Audit prihlasovania 15. 12. 2026: relácie do administrácie idú PO JEDNEJ.
// Dve súbežné relácie (napr. CSV import a poznámky objednávok v tej istej
// chvíli) by pri vypršanej uloženej relácii poslali dve prihlásenia naraz;
// druhá teraz počká a prevezme reláciu, ktorú prvá uložila
// (`shoptet-writeback/admin-session-store.ts`).
let adminSessionQueue: Promise<unknown> = Promise.resolve();

/**
 * Obal okolo Playwright relácie do administrácie. Relácia beží v dieťa procese,
 * ktorý pauzu nevidí, preto ju stráži a nastavuje rodič. Relácie idú po jednej.
 */
export function guardShoptetAdminSession<T>(context: string, run: () => Promise<T>): Promise<T> {
  const next = adminSessionQueue.then(() => guardedAdminSession(context, run));
  adminSessionQueue = next.catch(() => undefined);
  return next;
}

async function guardedAdminSession<T>(context: string, run: () => Promise<T>): Promise<T> {
  if (isShoptetBackoffActive()) throw backoffRejection(context);
  try {
    return await run();
  } catch (error) {
    if (isShoptetBlockedError(error)) {
      noteShoptetBlocked();
      noteShoptetAdminSessionBlocked();
    }
    throw error;
  }
}
