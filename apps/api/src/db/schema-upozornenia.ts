import { sql } from "drizzle-orm";
import { index, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./schema-users.js";

// issue 267: "Upozornenia" — jedna nástenka vecí, ktoré majiteľ musí vybaviť.
// `type` je OTVORENÝ zoznam — `vlastna_poznamka` (majiteľove vlastné
// poznámky, #267), `nevyzdvihnuta_zasielka` (prvý automatický zdroj, #268:
// `posta-uncollected/run.ts` volá `upsertUpozornenie` priamo zo svojho
// existujúceho denného behu), `vratenie` (druhý automatický zdroj, #269:
// import objednávok, `orders/ingest.ts`, volá `upsertUpozornenie` priamo zo
// svojej existujúcej DB transakcie, keď objednávka prejde do vrátkového
// stavu) a `vratena_zasielka` (tretí automatický zdroj, #299: TEN ISTÝ denný
// beh ako `nevyzdvihnuta_zasielka`, ale iný VÝZNAM — zásielka, ktorú Pošta SK
// hlási ako vrátenú ODOSIELATEĽOVI, nikdy nezamieňať s `vratenie`, ktorá
// sleduje vrátenie TOVARU zákazníkom cez stav objednávky) a `objednavka_visi`
// (štvrtý automatický zdroj, #301: TEN ISTÝ denný beh ako `vratenie` —
// import objednávok, `orders/ingest.ts` — ale iný VÝZNAM: objednávka, ktorá
// dlho visí v NEVYBAVENOM stave, nezávisle od toho, či je/nie je vo
// vrátkovom stave). Ďalší budúci automatický zdroj pridá SVOJU hodnotu
// vlastnou migráciou (`ALTER TYPE ... ADD VALUE`, rovnaký vzor ako
// `nedostupneEmailType`/`.claude/rules/testing.md`'s "Nová pgEnum hodnota"
// past). `source` je NEZÁVISLÝ, navždy 2-hodnotový enum — určuje UI
// schopnosť (len `vlastne` karty majú Upraviť/Zmazať), `type` je len farebný
// štítok.
export const upozornenieType = pgEnum("upozornenie_type", [
  "vlastna_poznamka",
  "nevyzdvihnuta_zasielka",
  "vratenie",
  "vratena_zasielka",
  "objednavka_visi",
  // issue 598: „Vypredané → Skladom" dnes nebežalo, lebo Shoptet blokoval IP
  // servera (WAF „Access temporarily blocked") aj počas všetkých opakovaní
  // (`scheduler/restock-block-retry.ts`). ZNOVA-OHLÁSITEĽNÁ kategória (#268
  // rodina) — úspešný beh restocku kartu automaticky zatvorí.
  "shoptet_blokovanie",
  // issue 611: odmietnutý zoznam produktov (`catalog/import-with-alert.ts`) a
  // vynechané položky objednávok (`orders/skipped-upozornenia.ts`). ZNOVA-
  // OHLÁSITEĽNÁ kategória, najbližší dobrý import kartu zatvorí.
  "import_shoptet",
  // E-shop má viac skladov a appka nevie, ktorý je sklad dodávateľov — spätný
  // zápis stavov sa zastavil (`shoptet-writeback/run-state-writeback.ts`).
  // ZNOVA-OHLÁSITEĽNÁ kategória, najbližší povolený zápis kartu zatvorí.
  "sklad_dodavatelov",
  // Veľkosť vypnutá (zásoba klesla na 0), hoci ju dodávateľ v tom čase
  // potvrdene mal — „Vypredané → Skladom" ju nezapne, operátor posúdi
  // (rozhodnutie majiteľa 3. 12. 2026, `restock/manual-off.ts`).
  // ZNOVA-OHLÁSITEĽNÁ kategória (#268 rodina), dedupKey
  // `velkost-vypnuta:<code>`; karta sa sama zatvorí, keď variant znova prejde
  // do `sellable` alebo `discontinued`. „✓ Vybavené" na tejto karte zruší
  // značku `variant.manual_off_at` (rozhodnutie majiteľa 6. 12. 2026,
  // `resolveUpozornenie`) — restock ju potom smie zapnúť.
  "velkost_vypnuta",
  // „Predaj skončil" pri produkte, ktorý má kusy v sklade predajne: appka
  // zapísala iba 0 v sklade dodávateľov, nič neskryla a rozhodnutie čaká
  // (`shoptet-writeback/select-states.ts`). dedupKey
  // `predaj-skoncil-kusy:<productKey>`; stavový zápis kartu zatvorí sám, keď
  // import ukáže, že predajňa kusy nemá („dokončené po doprodaní").
  "predaj_skoncil_kusy",
]);
export const upozornenieSource = pgEnum("upozornenie_source", ["vlastne", "appka"]);

export const upozornenie = pgTable(
  "upozornenie",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: upozornenieType("type").notNull(),
    source: upozornenieSource("source").notNull(),
    title: text("title").notNull(),
    details: text("details").notNull().default(""),
    // Odkaz priamo na miesto v appke, ktorého sa karta týka (napr.
    // "?tab=orders") — `null` pre vlastné poznámky, ktoré na nič neodkazujú.
    link: text("link"),
    // Dedup kľúč pre AUTOMATICKÉ zdroje (napr. "posta:EF123456789SK") —
    // VLASTNÉ poznámky ho nikdy nenesú (ostáva null). Postgres unique index
    // dovoľuje ľubovoľne veľa NULL hodnôt bez kolízie (rovnaká disciplína ako
    // `nedostupne_state`'s plain-text dedup stĺpce), takže vlastné poznámky
    // si navzájom nekolidujú.
    dedupKey: text("dedup_key"),
    // "Vybaviť do" — nepovinný dátum, ktorý majiteľ zadá pri vlastnej
    // poznámke (alebo ho prinesie automatický zdroj).
    dueAt: timestamp("due_at", { withTimezone: true }),
    // Kým je v budúcnosti, karta zmizne zo zoznamu aj z odznaku (`status.ts`).
    postponedUntil: timestamp("postponed_until", { withTimezone: true }),
    // `null` = ešte nevidené ("Nové"). Nastavuje sa hromadne pri OTVORENÍ
    // záložky (`POST /api/upozornenia/mark-seen`), nie per-karta kliknutím.
    seenAt: timestamp("seen_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    // `null` pri vyplnenom `resolvedAt` znamená "vybavené systémom" — #268's
    // `autoResolveByDedupKey` (`upozornenia/service.ts`) ho zámerne
    // NEVYPĹŇA; človek ho vyplní len cez `resolveUpozornenie` (ručné
    // "Vybavené").
    resolvedByUserId: uuid("resolved_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // ČIASTOČNÝ unique index — platí len KÝM je riadok nevyriešený
    // (`resolved_at IS NULL`). Bez `.where()` by druhý výskyt toho istého
    // `dedupKey` PO vyriešení prvého (napr. zásielka sa znova vyzdvihne a
    // znova zastaví o mesiac neskôr) narazil na unique-violation namiesto
    // vloženia nového riadku (`upsertUpozornenie`'s zámerné správanie —
    // vyriešený riadok sa NIKDY neobnovuje, dostane VLASTNÝ nový). Nájdené
    // integračným testom PRED mergom, nie odhadom.
    uniqueIndex("upozornenie_dedup_key_uq").on(t.dedupKey).where(sql`resolved_at IS NULL`),
    index("upozornenie_resolved_at_idx").on(t.resolvedAt),
    // Code review (issue 269): `upozornenie_dedup_key_uq` je ČIASTOČNÝ index
    // (`WHERE resolved_at IS NULL`), takže ho nemôže použiť dopyt, ktorý
    // naopak potrebuje VYRIEŠENÉ riadky (`orders/ingest.ts`'s dávkový
    // pre-check pre "vratenie" kandidátov, `.claude/rules/upozornenia.md`) —
    // ten by bez tohto plného (nepodmieneného) indexu na KAŽDOM behu importu
    // spravil sekvenčný sken celej (monotónne rastúcej) tabuľky.
    index("upozornenie_dedup_key_idx").on(t.dedupKey),
  ],
);
