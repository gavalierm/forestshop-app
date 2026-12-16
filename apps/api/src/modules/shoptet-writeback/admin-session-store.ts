import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext, BrowserContextOptions } from "playwright";
import { log } from "../../logger.js";

/**
 * Uložená relácia Shoptet administrácie a záznam prihlásení (audit
 * prihlasovania 15. 12. 2026: Shoptet zablokoval IP po sérii prihlásení —
 * „we-have-registered-a-login-attack-from-your-ip-address…"). Doteraz každá
 * Playwright relácia (CSV import, poznámky objednávok) začínala NOVÝM
 * prihlásením, lebo kontext prehliadača bol vždy prázdny.
 *
 * Pravidlá:
 * - cookies relácie (Playwright `storageState`) sa po prihlásení uložia do
 *   `<sessionDir>/storage-state.json` a ďalší beh ich načíta; nové prihlásenie
 *   iba keď /admin/ ukáže prihlasovací formulár (relácia vypršala);
 * - pred novým prihlásením rozhodne `loginRefusal` podľa `<sessionDir>/logins.json`:
 *   medzi pokusmi aspoň `LOGIN_GAP_MS`, najviac `LOGIN_MAX_PER_HOUR` za hodinu,
 *   po neúspešnom prihlásení žiadne ďalšie `LOGIN_FAIL_STOP_MS`. Odmietnutie
 *   nič neposiela a nič sa samo neopakuje;
 * - `sessionDir` nastavujú len produkčné konfigurácie (`config.ts`, env
 *   `SHOPTET_ADMIN_SESSION_DIR`); bez neho (testy proti fixture) sa nič
 *   neukladá ani neobmedzuje.
 */
export const LOGIN_GAP_MS = 10 * 60 * 1000;
export const LOGIN_MAX_PER_HOUR = 3;
export const LOGIN_FAIL_STOP_MS = 24 * 60 * 60 * 1000;

export interface LoginAttempt {
  readonly at: number;
  readonly ok: boolean;
  readonly note?: string;
}
export interface LoginLedger {
  readonly attempts: readonly LoginAttempt[];
  readonly stopUntil?: number;
  readonly reason?: string;
}

const statePath = (dir: string): string => join(dir, "storage-state.json");
const ledgerPath = (dir: string): string => join(dir, "logins.json");

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    // Chýbajúci súbor je bežný stav (prvý beh), čokoľvek iné má byť v logu vidno.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn({ path, rawErrorMessage: error instanceof Error ? error.message : String(error) }, "shoptet admin: uložený stav sa nedá prečítať");
    }
    return undefined;
  }
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${String(process.pid)}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, path);
}

/** Uložený `storageState` (objekt pre `browser.newContext`) alebo undefined, keď chýba či je poškodený. */
export async function readStorageState(dir: string | undefined): Promise<BrowserContextOptions["storageState"]> {
  if (dir === undefined) return undefined;
  const state = await readJson(statePath(dir));
  if (typeof state !== "object" || state === null || !Array.isArray((state as { cookies?: unknown }).cookies)) return undefined;
  return state as BrowserContextOptions["storageState"];
}

export async function saveStorageState(context: BrowserContext, dir: string | undefined): Promise<void> {
  if (dir === undefined) return;
  await mkdir(dir, { recursive: true });
  await writeAtomic(statePath(dir), JSON.stringify(await context.storageState()));
}

export async function readLoginLedger(dir: string): Promise<LoginLedger> {
  const raw = await readJson(ledgerPath(dir));
  if (typeof raw !== "object" || raw === null || !Array.isArray((raw as LoginLedger).attempts)) return { attempts: [] };
  return raw as LoginLedger;
}

const when = (t: number): string => new Date(t).toISOString();

/** Dôvod, prečo sa nové prihlásenie nesmie poslať; null = smie (jedno). */
export function loginRefusal(ledger: LoginLedger, now: number): string | null {
  if (ledger.stopUntil !== undefined && ledger.stopUntil > now) {
    return `prihlásenie je zastavené do ${when(ledger.stopUntil)} (${ledger.reason ?? "neúspešné prihlásenie"}); nové prihlásenie sa neposiela`;
  }
  const times = ledger.attempts.map((a) => a.at);
  const last = times.length === 0 ? 0 : Math.max(...times);
  if (now - last < LOGIN_GAP_MS) {
    return `posledné prihlásenie bolo ${when(last)} (pred menej než ${String(LOGIN_GAP_MS / 60000)} min) a relácia po ňom neplatí; opakované prihlásenie sa neposiela`;
  }
  if (times.filter((t) => now - t < 60 * 60 * 1000).length >= LOGIN_MAX_PER_HOUR) {
    return `za poslednú hodinu už boli ${String(LOGIN_MAX_PER_HOUR)} prihlásenia; ďalšie sa neposiela`;
  }
  return null;
}

/**
 * Volá sa dvakrát: s `ok: true` tesne PRED odoslaním (aby sa započítal aj pokus,
 * po ktorom beh spadne) a pri neúspechu ešte raz s `ok: false`, čo zastaví
 * ďalšie prihlásenia na `LOGIN_FAIL_STOP_MS`.
 */
export async function recordLoginAttempt(dir: string, ok: boolean, now: number, note?: string): Promise<void> {
  const old = await readLoginLedger(dir);
  const attempts = [...old.attempts.filter((a) => now - a.at < 24 * 60 * 60 * 1000), { at: now, ok, ...(note === undefined ? {} : { note }) }];
  const next: LoginLedger = ok
    ? { attempts, ...(old.stopUntil === undefined ? {} : { stopUntil: old.stopUntil, reason: old.reason }) }
    : { attempts, stopUntil: now + LOGIN_FAIL_STOP_MS, reason: `neúspešné prihlásenie ${when(now)}${note === undefined ? "" : `: ${note}`}` };
  await mkdir(dir, { recursive: true });
  await writeAtomic(ledgerPath(dir), JSON.stringify(next));
}
