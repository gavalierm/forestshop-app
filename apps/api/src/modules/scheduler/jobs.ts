import type { Database } from "../../db/client.js";
import { log } from "../../logger.js";
import { cleanupExpiredSessions } from "../auth/sessions.js";
import type { RunIngest } from "../catalog/ingest.js";
import { pruneRawSnapshots } from "../catalog/raw-store.js";
import { ORDERS_EXPORT_URL_NOT_CONFIGURED, type RunOrdersIngest } from "../orders/ingest.js";
import { pruneRawOrders } from "../orders/raw-prune.js";
import { isPostaUncollectedEnabled } from "../posta-uncollected/settings.js";
import type { PostaUncollectedRunResult } from "../posta-uncollected/run.js";
import { isOrderReminderEnabled } from "../order-reminder/settings.js";
import type { OrderReminderRunResult } from "../order-reminder/run.js";
import type { OrderNoteWritebackRunResult } from "../shoptet-writeback/run-order-note-writeback.js";
import type { ShoptetWritebackSequenceResult } from "../shoptet-writeback/run-writeback-sequence.js";
import { RESTOCK_JOB_NAME, RESTOCK_RUN_LOCK_KEY } from "../restock/constants.js";
import type { RestockRunResult } from "../restock/run.js";
import { isRestockEnabled } from "../restock/run.js";
import type { RestockRunObserver } from "./restock-block-retry.js";
import { SHOP_FEED_JOB_NAME } from "../shop-feed/constants.js";
import type { ShopFeedRunResult } from "../shop-feed/run.js";
import { SUPPLIER_STOCK_JOB_NAME } from "../supplier-stock/constants.js";
import type { SupplierStockRunResult } from "../supplier-stock/run.js";
import { PAIRING_SEARCH_JOB_NAME } from "../pairing-search/constants.js";
import { isPairingSearchEnabled } from "../pairing-search/settings.js";
import type { PairingSearchRunResult } from "../pairing-search/run.js";
import { startRunNow } from "./run-now.js";
import type { ScheduledJob } from "./types.js";

export const CATALOG_IMPORT_JOB_NAME = "catalog-import";
export const PRUNE_RAW_EXPORTS_JOB_NAME = "prune-raw-exports";
export const SESSION_CLEANUP_JOB_NAME = "session-cleanup";
export const ORDERS_IMPORT_JOB_NAME = "orders-import";
export const PRUNE_RAW_ORDERS_JOB_NAME = "prune-raw-orders";
export const SHOPTET_WRITEBACK_JOB_NAME = "shoptet-writeback";

// Rovnaká hláška ako `catalogImportJob`/`ordersImportJob` vyššie — operátor
// vidí to isté vysvetlenie, keď SHOPTET_ADMIN_USER/PASSWORD chýbajú.
export const SHOPTET_WRITEBACK_NOT_CONFIGURED =
  "Spätný zápis odkazov na dodávateľa do Shoptetu nie je nakonfigurovaný (chýba SHOPTET_ADMIN_USER/SHOPTET_ADMIN_PASSWORD)";

// Rovnaká hláška ako `catalog-routes.ts`'s 503 pri ručnom importe bez
// nakonfigurovaného SHOPTET_EXPORT_URL — operátor vidí to isté vysvetlenie na
// oboch miestach (ručný pokus aj naplánovaný beh).
const EXPORT_URL_NOT_CONFIGURED = "Import katalógu nie je nakonfigurovaný (chýba SHOPTET_EXPORT_URL)";

/**
 * Import katalógu (issue 184: hodinová kadencia, predtým `daily` 01:00 UTC —
 * majiteľov pôvodný pokyn "sync zo shoptetu ma bezat kazdu hodinu" #115 sa
 * pri zavedení uplatnil len na `ordersImportJob`, katalóg zostal denný).
 * Zmerané na produkcii (posledných 6 denných behov): trvanie 19.5-22.9 s —
 * zanedbateľné aj pri 24 behoch/deň. `:20` je mimo kolízie s ostatnými
 * hodinovými jobmi (`ordersImportJob` :45, `shoptetWritebackJob` :50,
 * `orderNoteWritebackJob` :55) — aspoň 25 min odstup od každého suseda
 * (25 min k `:45`/`:55` predošlej hodiny, 30 min k `:50`). Volá
 * EXISTUJÚCI `runIngest` (index.ts), nič sa nereimplementuje. Bohatý
 * výsledok (accepted/rejected/duplicate) sa aj tak zapíše do
 * `catalog_snapshot` samotným `ingestCatalog` — tento job_run záznam je len
 * scheduler-úrovňová viditeľnosť navyše ("bežal naozaj túto hodinu?"), nie
 * náhrada. Keď `runIngest` nie je nakonfigurované (chýba
 * SHOPTET_EXPORT_URL), job VYHODÍ — scheduler.ts to odchytí a zapíše ako
 * "failure" s touto správou, namiesto toho, aby beh ticho preskočil bez
 * záznamu.
 */
export function catalogImportJob(runIngest: RunIngest | undefined): ScheduledJob {
  return {
    name: CATALOG_IMPORT_JOB_NAME,
    schedule: { kind: "hourly", minuteUtc: 20 },
    async run(_db, now) {
      if (runIngest === undefined) throw new Error(EXPORT_URL_NOT_CONFIGURED);
      const result = await runIngest(now);
      // issue 611: odmietnutý export nesmie v Plánovači vyzerať ako úspech.
      if (result.status === "rejected") throw new Error(result.reason);
      return { detail: result };
    },
  };
}

/**
 * Mazanie surových exportov katalógu — volá existujúci `pruneRawSnapshots`.
 * Retencia skrátená z 30 na 14 dní (issue 184, súčasne so zavedením
 * hodinového `catalogImportJob` vyššie) — `storeRawSnapshot` sa volá LEN keď
 * sa obsah exportu LÍŠI od posledného prijatého (dedup na `contentSha256`,
 * `ingest.ts`), takže hodinová kadencia produkuje WORST CASE 24 nových
 * gzip súborov/deň (~3.7 MB každý na produkcii) namiesto 1 — a `/` na dev2
 * je na 98 % (len ~25 GB voľných, iné projekty na tom istom hostiteľovi).
 * Odvodený katalóg je celý v Postgrese (`pg_dump`-nutý) — surové súbory sú
 * len dôkazový materiál, takže skrátenie retencie nestojí nič a znižuje
 * worst-case peak z ~2.7 GB na ~1.24 GB. `apps/api/src/cli/
 * catalog-prune-raw.ts`'s `KEEP_DAYS` (manuálny/ops vstupný bod, mimo
 * scheduleru) dostal ROVNAKÚ hodnotu, aby oba vstupné body do retencie
 * zostali konzistentné. Schedule (denne 01:15) ostáva NEZMENENÁ — dátumový
 * cutoff odstráni nahromadené staršie súbory bez ohľadu na to, koľko
 * snapshotov medzitým pribudlo, netreba ju spúšťať častejšie.
 */
export function pruneRawExportsJob(keepDays = 14): ScheduledJob {
  return {
    name: PRUNE_RAW_EXPORTS_JOB_NAME,
    schedule: { kind: "daily", hourLocal: 1, minuteLocal: 15 },
    async run(db, now) {
      const result = await pruneRawSnapshots(db, { keepDays, now });
      return { detail: result };
    },
  };
}

/** Mazanie expirovaných relácií (#3) — `DELETE … WHERE expires_at < now()`. */
export function sessionCleanupJob(): ScheduledJob {
  return {
    name: SESSION_CLEANUP_JOB_NAME,
    schedule: { kind: "daily", hourLocal: 1, minuteLocal: 30 },
    async run(db, now) {
      const result = await cleanupExpiredSessions(db, now);
      return { detail: result };
    },
  };
}

/**
 * Import objednávok (#22, hodinová kadencia od #115) — rovnaký vzor ako
 * `catalogImportJob`, volá EXISTUJÚCI `ingestOrders` (cez `runOrdersIngest`
 * closure z `index.ts`), nič sa nereimplementuje. Žiadny nový advisory lock
 * na tejto úrovni — `ingestOrders` (`orders/ingest.ts`) už berie svoj
 * vlastný (`INGEST_ORDERS_ADVISORY_LOCK_KEY`) vnútri seba, presne ako
 * `catalogImportJob` nepridáva zámok navyše. Keď `SHOPTET_ORDERS_URL` nie je
 * nakonfigurované, job VYHODÍ — `scheduler.ts` to zapíše ako "failure" s
 * touto správou, namiesto toho, aby beh ticho preskočil bez záznamu.
 */
export function ordersImportJob(runOrdersIngest: RunOrdersIngest | undefined): ScheduledJob {
  return {
    name: ORDERS_IMPORT_JOB_NAME,
    // Kadencia: #22 denne 01:45 → #115 každú hodinu o :45 → issue 589
    // (majiteľ: "vie sa to refreshovat kazdych 15 min") každých 15 minút.
    // `isDue()` (`scheduler.ts`) periodizuje `everyMinutes` podľa 15-min
    // okna UTC (:00/:15/:30/:45), takže v tom istom okne sa nezopakuje.
    // Beh trvá 3–4 s (PROD, 2. 10. 2026) — kolízia s :50/:55 spätnými
    // zápismi (issue 122/123, ostávajú hodinové) nevadí, každý má vlastný
    // zámok a tick ich púšťa postupne.
    schedule: { kind: "everyMinutes", minutes: 15 },
    async run(_db, now) {
      if (runOrdersIngest === undefined) throw new Error(ORDERS_EXPORT_URL_NOT_CONFIGURED);
      const result = await runOrdersIngest(now);
      // issue 611: rovnako ako katalóg, odmietnutý export je zlyhaný beh.
      if (result.status === "rejected") throw new Error(result.reason);
      return { detail: result };
    },
  };
}

/**
 * Mazanie surových exportov objednávok starších než `keepDays` (#28) — volá
 * existujúci `pruneRawOrders` (čisto súborová retencia, objednávky nemajú
 * snapshotovú tabuľku, na rozdiel od katalógu). Žiadny DB prístup, teda ani
 * žiadny advisory lock.
 */
// Retencia surových exportov objednávok (issue 589): 30 → 7 dní. Import
// beží od issue 589 každých 15 min (96 súborov/deň, ~185 KB každý ≈ 18 MB/deň);
// pri pôvodných 30 dňoch by `/data/orders-raw` narástol zo 134 MB (24/deň ×
// 30) na ~530 MB. 7 dní = 672 súborov ≈ 124 MB, teda dnešná úroveň. Surové
// súbory appka NIKDY nečíta (len ich zapisuje `ingestOrders` pre ladenie),
// týždeň histórie na diagnostiku stačí — katalóg má 14 dní pri hodinovej
// kadencii (issue 184), objednávky majú 4× viac súborov za deň.
export const ORDERS_RAW_KEEP_DAYS = 7;

export function pruneRawOrdersJob(rawDir: string, keepDays = ORDERS_RAW_KEEP_DAYS): ScheduledJob {
  return {
    name: PRUNE_RAW_ORDERS_JOB_NAME,
    // Zostáva DENNÁ — mazanie starých surových exportov netreba spúšťať
    // častejšie (ani po issue 589, keď import beží každých 15 min). Súbeh s
    // importom neprekáža, `pruneRawOrders` nemá žiadny DB advisory zámok (viď
    // komentár vyššie), takže si nekonkuruje.
    // issue 293 review finding: `hourLocal: 2, minuteLocal: 0` je PRESNE
    // okamih jarného prechodu na letný čas v Europe/Bratislava (miestne
    // 02:00 v tú noc VÔBEC NEEXISTUJE — hodiny skočia z 01:59 rovno na
    // 03:00). Nie je to bug — `isDue()` job spustí správne hneď, ako
    // miestny čas dosiahne 03:00 — ale ten JEDEN deň v roku beh ticho
    // omešká asi o hodinu. `minuteLocal: 10` (namiesto 0) je zámerne mimo
    // presnej hranice prechodu, aby k tomuto miniatúrnemu ročnému
    // omeškaniu vôbec nedochádzalo.
    schedule: { kind: "daily", hourLocal: 2, minuteLocal: 10 },
    async run(_db, now) {
      const result = await pruneRawOrders(rawDir, { keepDays, now });
      return { detail: result };
    },
  };
}

export type RunShoptetWriteback = (
  db: Parameters<ScheduledJob["run"]>[0],
  now: Date,
) => Promise<ShoptetWritebackSequenceResult>;

/**
 * Spätný zápis do Shoptetu (issue 122 + issue 387 E7) — hodinovo, na :50
 * (mimo kolízie s `ordersImportJob`'s :45). Od E7 volá `run-writeback-
 * sequence.ts`'s `runShoptetWritebackSequence` — DVA nezávislé importy v
 * sekvencii (linkový, potom stavový, ten druhý gatovaný vlastným Štart/Stop
 * prepínačom), nie priamo `runShoptetWriteback`. Rovnaký injektovaná-
 * closure vzor ako `catalogImportJob`/`ordersImportJob`: `runWriteback` môže
 * byť `undefined`, keď `SHOPTET_ADMIN_USER`/`PASSWORD` nie sú nakonfigurované
 * (`index.ts` ju zostaví z `runShoptetWritebackSequence` +
 * `shoptetImportConfigFromBaseUrl` — OBIDVA podbehy zdieľajú tie isté
 * prihlasovacie údaje). Žiadny nový advisory lock (rovnaký dôvod ako pri
 * tamtých dvoch: v tomto tickete niet manuálneho triggeru, teda niet s čím
 * pretekať — `job_run` periodicita scheduler.ts sama vylučuje duplicitný
 * beh v tej istej hodine). Keď `runWriteback` je `undefined`, job VYHODÍ —
 * rovnaký vzor ako ostatné nepovinne-nakonfigurované joby vyššie.
 */
export function shoptetWritebackJob(runWriteback: RunShoptetWriteback | undefined): ScheduledJob {
  return {
    name: SHOPTET_WRITEBACK_JOB_NAME,
    schedule: { kind: "hourly", minuteUtc: 50 },
    async run(db, now) {
      if (runWriteback === undefined) throw new Error(SHOPTET_WRITEBACK_NOT_CONFIGURED);
      const result = await runWriteback(db, now);
      // Zastavený zápis stavov (viac skladov, neznámy sklad dodávateľov) nesmie
      // v Plánovači vyzerať ako úspech — rovnako ako odmietnutý katalóg.
      if (result.state.status === "stopped") throw new Error(result.state.reason);
      return { detail: result };
    },
  };
}

export const ORDER_NOTE_WRITEBACK_JOB_NAME = "order-note-writeback";

// Rovnaká hláška ako `shoptetWritebackJob` vyššie — zdieľa tú istú dvojicu
// premenných (`SHOPTET_ADMIN_USER`/`PASSWORD`), operátor vidí to isté
// vysvetlenie na oboch miestach.
export const ORDER_NOTE_WRITEBACK_NOT_CONFIGURED =
  "Spätný zápis poznámky objednávky do Shoptetu nie je nakonfigurovaný (chýba SHOPTET_ADMIN_USER/SHOPTET_ADMIN_PASSWORD)";

export type RunOrderNoteWriteback = (
  db: Parameters<ScheduledJob["run"]>[0],
  now: Date,
) => Promise<OrderNoteWritebackRunResult>;

/**
 * Spätný zápis appkinej poznámky (issue 123) — hodinovo, na `:55` (mimo
 * kolízie s `:45` import objednávok aj `:50` #122's spätný zápis odkazov na
 * dodávateľa). Rovnaký injektovaný-closure vzor ako `shoptetWritebackJob`
 * vyššie: `runOrderNoteWriteback` môže byť `undefined`, keď
 * `SHOPTET_ADMIN_USER`/`PASSWORD` nie sú nakonfigurované (`index.ts`).
 * Žiadny nový advisory lock (rovnaký dôvod ako #122 — v tomto tickete niet
 * manuálneho triggeru, teda niet s čím pretekať).
 */
export function orderNoteWritebackJob(runOrderNoteWriteback: RunOrderNoteWriteback | undefined): ScheduledJob {
  return {
    name: ORDER_NOTE_WRITEBACK_JOB_NAME,
    schedule: { kind: "hourly", minuteUtc: 55 },
    async run(db, now) {
      if (runOrderNoteWriteback === undefined) throw new Error(ORDER_NOTE_WRITEBACK_NOT_CONFIGURED);
      const result = await runOrderNoteWriteback(db, now);
      return { detail: result };
    },
  };
}

export const POSTA_UNCOLLECTED_JOB_NAME = "posta-uncollected";

export type RunPostaUncollected = (db: Database, now: Date) => Promise<PostaUncollectedRunResult>;

/**
 * "Nevyzdvihnuté zásielky" (issue 172) — denne o 09:00 Europe/Bratislava
 * (issue 293: `hourLocal`/`minuteLocal` sú teraz SKUTOČNE miestny čas —
 * appka aj kontajner predtým bežali v UTC bez nastaveného pásma, takže
 * literál `hourLocal: 7` sa PRED opravou interpretoval ako 7:00 UTC =
 * 09:00 slovenského letného času (08:00 v zime) — to bol zámer odjakživa.
 * Samotná oprava časového pásma (issue 293) tento literál nechala
 * nedotknutý, čo by ho zmenilo na 07:00 SKUTOČNE miestneho — o dve hodiny
 * skôr, než malo — preto ho tento následný tiket vrátil na 9, aby zostal
 * skutočný cieľový čas 09:00 Europe/Bratislava). Na rozdiel od
 * `catalogImportJob`/`ordersImportJob` NIE JE `run` nikdy `undefined` — táto
 * automatizácia číta priamo z už importovaných objednávok (žiadna
 * samostatná URL na nakonfigurovanie), a chýbajúce SMTP/BCC rieši
 * `runPostaUncollected` SAMA (per-zásielka, viditeľne v `job_run.detail`),
 * nikdy vyhodením. Tento wrapper kontroluje LEN `enabled` flag PRED behom —
 * "Spustiť teraz" (`http/posta-uncollected-routes.ts`) volá `run` PRIAMO,
 * bez tejto kontroly (návrhový komentár na issue 172: manuálny beh je
 * explicitná ľudská akcia, funguje bez ohľadu na Štart/Stop).
 */
export function postaUncollectedJob(run: RunPostaUncollected): ScheduledJob {
  return {
    name: POSTA_UNCOLLECTED_JOB_NAME,
    schedule: { kind: "daily", hourLocal: 9, minuteLocal: 0 },
    async run(db, now) {
      const enabled = await isPostaUncollectedEnabled(db);
      if (!enabled) {
        return { detail: { skipped: true, reason: "automatizácia je vypnutá (Štart/Stop)" } };
      }
      const result = await run(db, now);
      return { detail: result };
    },
  };
}

export const ORDER_REMINDER_JOB_NAME = "order-reminder";

export type RunOrderReminder = (db: Database, now: Date) => Promise<OrderReminderRunResult>;

/**
 * "Pripomienky objednávok" (issue 173) — denne o 08:00 Europe/Bratislava
 * (issue 293: `hourLocal`/`minuteLocal` sú teraz SKUTOČNE miestny čas —
 * rovnaký dôvod ako `postaUncollectedJob` vyššie: literál `hourLocal: 6` sa
 * PRED opravou interpretoval ako 6:00 UTC = 08:00 slovenského letného času
 * (07:00 v zime), čo bol zámer odjakživa. Samotná oprava časového pásma ho
 * nechala nedotknutý, čo by ho zmenilo na 06:00 SKUTOČNE miestneho — o dve
 * hodiny skôr — preto ho tento následný tiket vrátil na 8). Rovnaký
 * vzor ako `postaUncollectedJob`: `run` nie je nikdy `undefined` (číta priamo
 * z už importovaných objednávok), chýbajúce OPENAI_API_KEY/MAIL_HOST/BCC rieši
 * `runOrderReminder` SAMA (per-objednávka, viditeľne v `job_run.detail`),
 * nikdy vyhodením. Tento wrapper kontroluje LEN `enabled` flag PRED behom —
 * "Spustiť teraz" aj ručné per-riadkové akcie (`http/order-reminder-routes.ts`)
 * volajú `run`/override PRIAMO, bez tejto kontroly (majiteľov komentár na
 * tickete + návrhový komentár: manuálna akcia je explicitná ľudská akcia).
 */
export function orderReminderJob(run: RunOrderReminder): ScheduledJob {
  return {
    name: ORDER_REMINDER_JOB_NAME,
    schedule: { kind: "daily", hourLocal: 8, minuteLocal: 0 },
    async run(db, now) {
      const enabled = await isOrderReminderEnabled(db);
      if (!enabled) {
        return { detail: { skipped: true, reason: "automatizácia je vypnutá (Štart/Stop)" } };
      }
      const result = await run(db, now);
      return { detail: result };
    },
  };
}

export type RunSupplierStock = (db: Database, now: Date) => Promise<SupplierStockRunResult>;

/**
 * "Dodávateľský sklad" (issue 212) — denne o 01:00 Europe/Bratislava (issue 598:
 * presunuté zo 04:20 — beh trvá ~1,5–2 h a reťazený restock musí zapísať do
 * Shoptetu PRED ranným blokom IP 04:05–08:15, `jobs-morning-window.test.ts`; issue
 * 293: predtým sa `hourLocal`/`minuteLocal` reálne interpretovali ako UTC,
 * appka teraz behá o 1-2 hodiny SKÔR, než predtým — poradie a rozostup
 * medzi nočnými jobmi nižšie ostávajú NEZMENENÉ), teda dostatočne PRED
 * automatizáciou prepínania (issue 213), aby tá pracovala s čerstvými dátami
 * z tejto noci, a zároveň mimo `pruneRawExportsJob` (01:15) /
 * `sessionCleanupJob` (01:30) / `pruneRawOrdersJob` (02:10).
 *
 * Žiadny `enabled` prepínač (na rozdiel od `postaUncollectedJob`/
 * `orderReminderJob`): scraper nikam nezapisuje, len číta stránky
 * dodávateľov — chrániť treba až zápis do Shoptetu, ktorý robí issue 213.
 */
/** issue 561: voliteľný hák spustený PO ÚSPEŠNOM behu supplier-stocku (nie po
 * zlyhaní) — `index.ts` ním reťazí restock (viď `buildRestockAfterSupplierStock`
 * nižšie). Chyba v `afterRun` sa LOGUJE, ale nezhodí supplier-stock beh: jeho
 * `job_run` riadok je už čo je (scraper dobehol), reťaz je len nadstavba. */
export type SupplierStockAfterRun = (db: Database, now: Date) => Promise<void>;

export function supplierStockJob(run: RunSupplierStock, afterRun?: SupplierStockAfterRun): ScheduledJob {
  return {
    name: SUPPLIER_STOCK_JOB_NAME,
    schedule: { kind: "daily", hourLocal: 1, minuteLocal: 0 },
    async run(db, now) {
      // `run` vyhodí pri zlyhaní scrapera → afterRun sa NIKDY nespustí (reťaz
      // nemá bežať nad neúplnými dátami), chybu prevezme scheduler.ts.
      const detail = await run(db, now);
      if (afterRun !== undefined) {
        try {
          await afterRun(db, now);
        } catch (error) {
          const rawErrorMessage = error instanceof Error ? error.message : String(error);
          log.error(
            { jobName: SUPPLIER_STOCK_JOB_NAME, rawErrorMessage },
            "supplier-stock: reťazený afterRun (restock) zlyhal — supplier-stock beh ostáva úspešný",
          );
        }
      }
      return { detail };
    },
  };
}

export type RunRestock = (db: Database, now: Date) => Promise<RestockRunResult>;

/**
 * "Vypredané → Skladom" (issue 213) — denne o 08:40 Europe/Bratislava (issue 598:
 * presunuté zo 04:50 mimo ranného bloku IP Shoptetu; hlavná cesta je reťaz po
 * supplier-stocku ~03:00, toto je fallback; issue
 * 293 — pozri poznámku na `supplierStockJob` vyššie), teda 30 minút PO
 * `supplierStockJob` (04:20), aby pracovalo s potvrdeniami z tejto noci.
 *
 * Na rozdiel od scrapera MÁ `enabled` prepínač: toto je jediná automatizácia,
 * ktorá sama od seba zapisuje do živého e-shopu. Manuálne "Spustiť teraz"
 * beží vždy, bez ohľadu na prepínač (explicitná ľudská akcia — rovnaká úvaha
 * ako `postaUncollectedJob`).
 */
/** issue 561: jediný zdroj pravdy pre dôvod „vypnuté" a hlášku „chýbajú údaje"
 * — zdieľajú ich naplánovaný `restockJob` (04:50) aj reťazený `afterRun`
 * (`buildRestockAfterSupplierStock`), aby to bola JEDNA logika, nie dve kópie. */
export const RESTOCK_DISABLED_REASON = "automatizácia je vypnutá (Štart/Stop)";
export const RESTOCK_MISSING_CREDENTIALS_MESSAGE =
  "Chýbajú prihlasovacie údaje do Shoptet administrácie — prepnutie sa nedá zapísať.";
/** issue 561: detail reťazeného restocku nesie tento `trigger`, aby sa
 * v `job_run` odlíšil od naplánovaného 04:50 fallbacku (schema-kompatibilné —
 * UI Zod schéma neznáme kľúče strippuje). */
export const RESTOCK_TRIGGER_AFTER_SUPPLIER_STOCK = "after-supplier-stock";

export type RestockRunDecision =
  | { readonly action: "skip"; readonly detail: { readonly skipped: true; readonly reason: string } }
  | { readonly action: "run"; readonly run: RunRestock };

/**
 * Zdieľaná brána restocku (issue 561) — rešpektuje `isRestockEnabled` A
 * chýbajúce Shoptet údaje PRESNE ako pôvodný `restockJob.run`: vypnuté →
 * `skip` so štandardným dôvodom; zapnuté ale bez údajov (`run === undefined`)
 * → vyhodí; inak `run` s úzko-typovaným (nie-undefined) `run`. Vypnuté sa
 * kontroluje PRV než údaje (rovnaké poradie ako predtým). Používajú ju obe
 * cesty (naplánovaný `restockJob` aj reťazený `afterRun`), takže sa nemôžu
 * rozísť.
 */
export async function decideRestockRun(db: Database, run: RunRestock | undefined): Promise<RestockRunDecision> {
  const enabled = await isRestockEnabled(db);
  if (!enabled) return { action: "skip", detail: { skipped: true, reason: RESTOCK_DISABLED_REASON } };
  if (run === undefined) throw new Error(RESTOCK_MISSING_CREDENTIALS_MESSAGE);
  return { action: "run", run };
}

/**
 * issue 598: spustí restock a jeho výsledok odovzdá `observe` (opakovanie po
 * bloku Shoptetu + karta na Upozorneniach, `restock-block-retry.ts`). Chyba sa
 * vždy šíri ďalej (job_run `failure`); `observe` sám nikdy nevyhodí. Volajú ho
 * VŠETKY tri cesty restocku (04:50, reťaz po supplier-stocku, opakovanie po
 * bloku), takže sa nemôžu rozísť. Vypnutý restock (`skip`) sa nepozoruje.
 */
export async function runObservedRestock(
  db: Database,
  now: Date,
  run: RunRestock,
  observe: RestockRunObserver | undefined,
): Promise<RestockRunResult> {
  let result: RestockRunResult;
  try {
    result = await run(db, now);
    // Zastavený restock (viac skladov, sklad dodávateľov nie je istý) nesmie
    // v Plánovači vyzerať ako úspech — rovnako ako zastavený zápis stavov.
    if (result.status === "stopped") throw new Error(result.reason);
  } catch (error) {
    await observe?.({ ok: false, error });
    throw error;
  }
  await observe?.({ ok: true });
  return result;
}

export function restockJob(run: RunRestock | undefined, observe?: RestockRunObserver): ScheduledJob {
  return {
    name: RESTOCK_JOB_NAME,
    schedule: { kind: "daily", hourLocal: 8, minuteLocal: 40 },
    async run(db, now) {
      const decision = await decideRestockRun(db, run);
      if (decision.action === "skip") return { detail: decision.detail };
      return { detail: await runObservedRestock(db, now, decision.run, observe) };
    },
  };
}

/**
 * issue 561: `afterRun` hák pre `supplierStockJob`, ktorý po dobehnutí
 * supplier-stocku spustí restock cez EXISTUJÚCI `startRunNow` (ten istý
 * mechanizmus ako tlačidlo „Spustiť teraz", `run-now.ts`: neblokujúci
 * `pg_try_advisory_lock`, vlastný `job_run` riadok, fire-and-forget). `run`
 * MUSÍ byť ODOMKNUTÝ variant (`runRestockLocked`) — `startRunNow` zámok už
 * drží, takže `runRestock` (ktorý si berie ten istý zámok znova) by uviazol
 * (viď `run-now.ts` modulový komentár). Naplánovaný `restockJob` (04:50)
 * ostáva ako fallback (idempotentný). Reťazený beh nesie `trigger`.
 */
export function buildRestockAfterSupplierStock(run: RunRestock | undefined, observe?: RestockRunObserver): SupplierStockAfterRun {
  // issue 561 (Nález 2): reťaz sa spúšťa AŽ po dobehnutí supplier-stocku (na
  // PROD ~2 h po jeho tick-ovom `now`), takže ZÁMERNE ignoruje `now`
  // supplier-stocku a berie SKUTOČNÝ čas svojho štartu (`new Date()`).
  // `startRunNow` tento čas zapíše do `job_run.started_at` (run-now.ts) A
  // odovzdá ho `run(now)`; tick-ové `now` supplier-stocku by spravilo z
  // reťazeného behu falošný ~2-hodinový beh so zlým „Posledný beh" časom a
  // zlou hláškou „Beh už prebieha (spustený o …)".
  return async (db) => {
    const startedAt = new Date();
    await startRunNow(
      db,
      {
        jobName: RESTOCK_JOB_NAME,
        lockKey: RESTOCK_RUN_LOCK_KEY,
        run: (n) => runChainedRestock(db, n, run, observe),
      },
      startedAt,
      () => undefined,
    );
  };
}

async function runChainedRestock(
  db: Database,
  now: Date,
  run: RunRestock | undefined,
  observe: RestockRunObserver | undefined,
): Promise<Record<string, unknown>> {
  const decision = await decideRestockRun(db, run);
  if (decision.action === "skip") {
    return { ...decision.detail, trigger: RESTOCK_TRIGGER_AFTER_SUPPLIER_STOCK };
  }
  const result = await runObservedRestock(db, now, decision.run, observe);
  return { ...result, trigger: RESTOCK_TRIGGER_AFTER_SUPPLIER_STOCK };
}

export type RunShopFeed = (db: Database, now: Date) => Promise<ShopFeedRunResult>;

/**
 * Obnovenie mapy „kód variantu → adresa detailu" z feedu pre porovnávače
 * (issue 220) — denne o 03:50 Europe/Bratislava (issue 293 — pozri poznámku
 * na `supplierStockJob` vyššie), teda PRED `supplierStockJob` (04:20) aj
 * `restockJob` (04:50), aby overovací zoznam ráno ukazoval čerstvé adresy.
 *
 * Vlastný advisory zámok NEMÁ: na rozdiel od `postaUncollectedJob` či
 * `supplierStockJob` nemá manuálny spúšťač, takže jediným zdrojom behov je
 * scheduler, ktorý ich už serializuje.
 *
 * Žiadny `enabled` prepínač: job nikam nezapisuje do e-shopu, len číta
 * verejný feed a plní pomocnú tabuľku adries.
 */
export function shopFeedJob(run: RunShopFeed): ScheduledJob {
  return {
    name: SHOP_FEED_JOB_NAME,
    schedule: { kind: "daily", hourLocal: 3, minuteLocal: 50 },
    async run(db, now) {
      return { detail: await run(db, now) };
    },
  };
}

export type RunPairingSearch = (db: Database, now: Date) => Promise<PairingSearchRunResult>;

/**
 * "Profesionálne párovanie produktov" — gather beh (issue 387 E3), denne o
 * 03:35 Europe/Bratislava (zadanie), teda pred `shopFeedJob` (03:50) aj
 * ostatnými nočnými jobmi nižšie (04:20/04:50).
 *
 * MÁ `enabled` prepínač, default VYPNUTÝ — na rozdiel od `shopFeedJob`
 * (číta len verejný feed) tento beh reálne obieha weby dodávateľov
 * (WETLAND/BETALOV/ODIMON), čo appka nemá začať robiť v noci skôr, než
 * bude čo ukazovať (E4/E5 dodá overenie + obrazovku). "Spustiť teraz"
 * (`http/pairing-search-routes.ts`) beží VŽDY bez ohľadu naň — rovnaká
 * úvaha ako `postaUncollectedJob`/`orderReminderJob`/`restockJob` vyššie.
 */
export function pairingSearchJob(run: RunPairingSearch): ScheduledJob {
  return {
    name: PAIRING_SEARCH_JOB_NAME,
    schedule: { kind: "daily", hourLocal: 3, minuteLocal: 35 },
    async run(db, now) {
      const enabled = await isPairingSearchEnabled(db);
      if (!enabled) {
        return { detail: { skipped: true, reason: "automatizácia je vypnutá (Štart/Stop)" } };
      }
      const result = await run(db, now);
      return { detail: result };
    },
  };
}
