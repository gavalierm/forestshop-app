---
paths:
  - "apps/api/src/modules/catalog/**"
  - "apps/api/src/modules/shop-availability/**"
  - "apps/api/src/http/catalog-routes.ts"
  - "apps/web/src/catalogApi.ts"
  - "apps/web/src/components/CatalogPage.tsx"
  - "scripts/catalog-*.ts"
  - "apps/api/src/cli/catalog-*.ts"
---

# Katalóg zo Shoptetu

- **Export je cp1250, `;`-oddelený, 265 stĺpcov, ~14 000 riadkov, ~54 MB** a popisy
  obsahujú zalomenia riadkov vnútri zacitovaných buniek. Preto je parser vlastný
  (`csv.ts`) a nie knižnica; dekóduje ho vstavaný `TextDecoder("windows-1250")`,
  žiadna závislosť. Hlavička končí bodkočiarkou, takže posledný (265.) stĺpec má
  prázdne meno — `columns` si ho ponecháva, do záznamu riadku sa nedáva.
  **Export s dvoma skladmi (testovací Shoptet, 14. 12. 2026) je UTF-8 s BOM** —
  `decodeShoptetExport` (`csv.ts`, aj pre objednávky): BOM → UTF-8 (`fatal`), inak
  cp1250. Iný dekodér nepíš.
- **Dva sklady: export nemá `stock` ani `stockLocation`, ale `stock:<presný názov
  skladu>` pre každý sklad** (diakritika aj medzery ostávajú, premenovanie skladu
  premenuje stĺpec). Brána prijme `stock` ALEBO aspoň jeden `stock:<sklad>`;
  prechod z `stock` na sklady nie je dôvod na odmietnutie. **Nový tvar má
  prednosť:** keď posledný prijatý export mal sklady, export so starým `stock`
  brána odmietne (`previousAcceptedWarehouses`; pokazená šablóna exportu alebo
  zrušený sklad by inak vrátili zápis k `stock` = predajňa). Keď je nastavený sklad dodávateľov
  (`supplier_warehouse_settings`) a export s viacerými skladmi jeho stĺpec nemá,
  brána export odmietne. `variant.stock` = SÚČET skladov (tak predáva e-shop,
  nároky ho robia záporným — záporné nie je `invalid_stock`), `variant.
  stock_by_warehouse` = `{sklad: kusy}` (null pri jednom `stock`),
  `catalog_snapshot.stock_warehouses` = sklady exportu (null = jeden `stock`) —
  podľa neho spätný zápis vie tvar e-shopu (`.claude/rules/shoptet-writeback.md`).
- **`code` je identita variantu. Identita produktu je export's `guid`** (review
  task-5-fix-1), NIE prefix `code` pred prvou lomkou — merané na reálnom exporte,
  prefixové zoskupovanie bolo v oboch smeroch chybné (zlučovalo nesúvisiace
  produkty pod ten istý prefix, rozdeľovalo jeden produkt naprieč viacerými
  prefixmi). `guid` je stabilný identifikátor zo Shoptetu, jeden na produkt, na
  KAŽDOM riadku — je aj `product.key`, aj samostatný stĺpec `variant.guid` (uložený
  priamo na riadku, nezávisle od FK, presne z rovnakého dôvodu ako gzipnuté surové
  bajty nižšie). `pairCode` NIE je identita ani produktu ani variantu — je len
  poradové číslo od Shoptetu a pri ~2 700 jednovariantných produktoch je prázdne.
  `code`-prefix pred prvou lomkou si ponecháva len odvodenie `sizeLabel`
  (`40237/3XL` → veľkosť `3XL`).
- **Od 3. 12. 2026 je obchod riadený ZÁSOBOU a zásoba stav RIADI** (Shoptet:
  globálne „Nákup do mínusu = Nepovoliť – zobraziť produkt"). `deriveVariantState`
  (`availability.ts`): skrytý produkt (`HIDDEN_VISIBILITIES`) → `discontinued`;
  `variantVisibility` "0" → `discontinued`; efektívny text obsahuje „skon"
  („Predaj skončil", historicky „Predaj výrobku skončil") → `discontinued`
  (aj tvar, ktorý appka zapisuje od rozhodnutia majiteľa 5. 12. 2026: zásoba 0,
  `availabilityInStock` prázdne, `availabilityOutOfStock` „Predaj skončil";
  starý tvar s oboma textami „Predaj skončil" tiež);
  inak **zásoba > 0 → `sellable`, zásoba <= 0 → `out_of_stock`**. Iné texty
  („Vypredané", „Není skladem", …) o predaji už nerozhodujú. `effectiveAvailabilityText`
  napodobňuje Shoptet: pole vybrané podľa zásoby, a keď je prázdne,
  PREDVOLENÝ text podľa zásoby (> 0 „Skladom", inak „Momentálne vypredané") —
  NIKDY druhé pole. Dôkaz (export 3. 12. 2026): TX-TS-PZ/L má zásobu 999999,
  `availabilityInStock` prázdne, `availabilityOutOfStock` „Momentálne
  vypredané" — web ukazuje InStock, staré pravidlo (siahnuť po druhom poli)
  odvodilo `out_of_stock`. Platné dostupnosti v Shoptete sú LEN tri
  (Skladom / Momentálne vypredané / Predaj skončil); názvy, zásoby (999999 /
  0) a predvolené texty má JEDINÝ zdroj `shop-availability/states.ts` —
  nikdy literál inde. Predvolené texty sú globálne nastavenie obchodu: appka
  ich do poľa riadka nezapisuje (rozhodnutie majiteľa 7. 12. 2026, výslovný
  text by nastavenie prepísal), prázdne pole je preto bežný tvar a starý
  výslovný „Skladom" / „Momentálne vypredané" sa vyprázdni pri zápise riadka
  (`.claude/rules/shoptet-writeback.md`). **Výnimka „povoliť mínus"** (`negativeAmount` 1, ~124
  produktov k 3. 12. 2026) sa pri zásobe 0 kúpiť dá, appka ju zatiaľ vedie ako
  `out_of_stock` (nerieši sa — ak to bude treba, rozhodne o tom vlastný ticket).
  Prvý import po nasadení preklasifikuje varianty so zásobou <= 0 a prázdnym
  textom z `sellable` na `out_of_stock` bez toho, aby sa v Shoptete niečo
  zmenilo — preto značka ručného vypnutia (`restock/manual-off.ts`) meria
  POKLES ZÁSOBY, nie zmenu stavu.
- **HISTORICKÉ (platilo do 3. 12. 2026, kým obchod dovoľoval nákup do mínusu):
  `stock` NEVSTUPUJE do odvodenia stavu variantu a prázdny text dostupnosti
  NIE JE vypredané (issue 219, zmerané na produkcii 4. 8. 2026).** Majiteľ v
  Shoptete skladovú logistiku NEPOUŽÍVA a `negativeAmount = 1` je nastavené na
  VŠETKÝCH 14 071 riadkoch exportu — zákazník teda produkt kúpi aj pri nulovej
  či zápornej zásobe. Prázdna dostupnosť neznamená „vypredané", ale „produkt
  nemá priradenú dostupnosť", takže Shoptet zobrazí PREDVOLENÚ — na tomto
  e-shope zelené „Skladom" (naživo overené: `10-12106-087`, `10-11284-083`,
  pončo Deerhunter Survivor → všetky `schema.org/InStock`; kontrolne
  `60031/XXL` s textom „Vypredané" naozaj vracia `OutOfStock`). Pôvodné
  pravidlo (prázdny text + `stock <= 0` → `out_of_stock`) označilo 6 793
  variantov za vypredané a automatizácia „Vypredané → Skladom" ich ponúkla na
  zapnutie, hoci sú bežne v predaji. **Test na KAŽDÉ ďalšie pravidlo
  odvodzujúce niečo zo `stock`: over to na ŽIVEJ stránke produktu
  (`schema.org/InStock`/`OutOfStock`), nie z hodnoty v exporte** — v tomto
  obchode bola vtedy zásoba dekoratívna. (Overovanie na živej stránke platí
  naďalej; dekoratívna zásoba už nie.)
- **HISTORICKÉ — rozdelenie textov dostupnosti na reálnom exporte** (viditeľné
  varianty, 4. 8. 2026, pred prechodom na stav riadený zásobou): prázdny text
  6 793, „Predaj výrobku skončil" 5 692, „Skladom" 512, „Vypredané" 145,
  „Momentálne nedostupné" 18. Naozaj vypredaných viditeľných variantov je teda
  153, nie tisíce.
- **Dostupnosť je voľný text, nie číselník.** Reálne pozorované hodnoty: `Skladom`,
  `Skladem`, `Vypredané`, `Predaj výrobku skončil`, `Není skladem`,
  `Momentálne nedostupné`, `Dodanie 1-3 dni`, `Na dotaz`, `Predobjednávka`. Pôvodný
  text sa ukladá nezmenený, stav (`sellable`/`out_of_stock`/`discontinued`) sa
  ODVODZUJE v `availability.ts` (od 3. 12. 2026 zo zásoby + značky „skon", viď
  vyššie). Nový text pribudne → doplň pravidlo AJ test tam, nikdy nie
  „opravou" uloženého textu. Appka sama do Shoptetu zapisuje LEN tri platné
  názvy (`.claude/rules/shoptet-writeback.md`).
- **`variantVisibility` je per-variantný prepínač, NEZÁVISLÝ od `productVisibility`**
  (final-wave-b, položka 5.3 — rozhodnuté POUŽIŤ ho, nie len nechať ako
  štrukturálny/povinný stĺpec bez efektu). Skutočné hodnoty v exporte: "0"
  (Shoptet vypol PRÁVE TENTO variant, napr. jednu veľkosť z radu), "1", alebo
  prázdny reťazec (~2 700 jednovariantných produktov ho často nevypĺňa —
  prázdny sa berie ako viditeľný, nikdy ako vypnutý). **"0" znamená
  `discontinued`, NIE `out_of_stock` (issue 219, druhá vlna)** — vypnutá
  veľkosť je vedomé „nepredávať" (rovnaká trieda ako `detailOnly`), nie
  „došiel tovar". Rozdiel je nosný: `out_of_stock` je VSTUPOM do automatizácie
  „Vypredané → Skladom", takže pri starom zaradení sa 233 vypnutých variantov
  (z 682 riadkov s "0" v reálnom exporte) stalo kandidátmi na zapnutie — a
  zápis textu dostupnosti by ich aj tak nezapol, lebo vypnutie je iné pole.
  Kontrola beží PRED textovými značkami, takže text „Vypredané" vypnutý
  variant nestiahne späť medzi kandidátov. Restock kotvou na
  `state=out_of_stock` skrytú veľkosť nikdy nezapne. Od 3. 12. 2026 je
  skrytá veľkosť = „Predaj skončil" a stavový zápis z Párovania ju tak aj
  zapisuje (`variantVisibility` 0, jediná viditeľná 1). Od rozhodnutia
  majiteľa 5. 12. 2026 sa surová hodnota ukladá do `variant.variant_visibility`
  (`text not null default ''`) spolu s poradím dátového riadku v exporte
  `variant.export_row` (1 = prvý; `mapRow(row, exportRow)`, migrácia 0071) —
  stavový zápis „Už sa nebude predávať" podľa nich vyberá veľkosť, ktorá
  ostane viditeľná (`.claude/rules/shoptet-writeback.md`). Varianty z
  importov pred migráciou majú prázdny reťazec (`''`) a `null`, kým ich ďalší import neprepíše.
- **Brána prijatia (`validation.ts`) je to, čo drží #277, #281 a #286 mimo.** Kontroluje
  v poradí: neprázdnosť a minimálnu veľkosť, prítomnosť povinných STĹPCOV (vrátane
  `guid` od review task-5-fix-1 — identita produktu, odmietne sa rovnako ako
  chýbajúci `supplier`), počet poškodených riadkov, počet POUŽITEĽNÝCH záznamov
  proti počtu rozparsovaných riadkov (`usableRecordCount`, review task-5-fix-1 —
  export s prázdnym `code` na každom riadku inak prejde a blanketový missing-update
  vymaže celý katalóg), a napokon počet riadkov proti PODLAHE. Podlaha je MAXIMUM
  z pomerovej hranice (80 % posledného prijatého importu) a absolútnej hranice
  1 000 riadkov — NA KAŽDOM importe, nielen prvom. Samotná pomerová hranica by sa
  dala ratchetnúť smerom k nule cez opakované, mierne klesajúce prijaté exporty
  (napr. 1 → 0, lebo floor(1 × 0,8) = 0) — presne to bol incident #286, dosiahnutý
  cez bránu postavenú na to, aby mu zabránila. Nikdy sem nepridávaj „fail-open" vetvu.
- **Skutočné zmenšenie katalógu (> 20 %) potvrdzuje človek, jednorazovo (issue 611).**
  8. – 14. 12. 2026 zmizlo zo Shoptetu ~3 400 ukončených variantov, brána každý export
  odmietla a katalóg stál týždeň; nové kódy potom chýbali v „Na objednanie". Postup:
  (1) porovnaj posledný surový export (`raw_path` v `catalog_snapshot`) s `variant` —
  miznúce riadky majú byť `discontinued`, celé produkty preč, žiadny v otvorenej
  objednávke; (2) `docker exec forestshop-app-1 node apps/api/dist/cli/catalog-ingest.js
  --accept-shrink=<overený počet riadkov>`. Prepínač nahradí LEN základ porovnania (80 %
  z potvrdeného počtu namiesto posledného prijatého); nikdy ho
  nezapájaj do plánovača ani HTTP. Import volaj cez `importCatalog`
  (`import-with-alert.ts`), nie priamo `ingestCatalog` — inak chýba karta v Upozorneniach.
- **Úplne PRVÝ import sa nemá voči čomu overiť — je to dôvera pri prvom použití
  (trust-on-first-use), nie chyba brány.** Bez predchádzajúceho prijatého snapshotu
  platí len absolútna podlaha (`absoluteMinRows`); skrátený alebo len čiastočný
  prvý export ju pokojne prejde a stane sa ZÁKLADOM pre KAŽDÉ ďalšie porovnanie
  (pomerová hranica sa odvodzuje práve od neho). Toto je NAJHODNOTNEJŠIA
  prevádzková inštrukcia celej fázy: prvý prijatý import musí človek vizuálne
  skontrolovať (napr. cez `/api/catalog/snapshots` + náhľad pár variantov na
  stránke) — brána sama chybný prvý import zachytiť nevie, a žiadny neskorší
  import ju už nezachráni, len na nej stavia ďalej.
- **Anomálie z ODMIETNUTÉHO exportu sa NEZAPÍŠU — sú vypočítané a zahodené.**
  `ingestCatalog` (`ingest.ts`) vracia `rejected` verdikt PRED vložením do
  `ingest_issue` (ten insert je až za `if (judgement.verdict === "rejected") { …
  return …; }`), takže po odmietnutí neostáva žiadny riadok anomálie — jediný
  dôkaz je gzipnutý surový súbor v `CATALOG_RAW_DIR` (pozri nižšie), na ktorý
  treba shell prístup k Docker zväzku. Nehľadaj anomálie odmietnutého importu v
  `ingest_issue` — tam nikdy neboli.
- **Konflikt DODÁVATEĽA v rámci produktovej skupiny je TICHO first-wins —
  nevyrába anomáliu.** `ingestCatalog`'s slučka cez `productValues` kontroluje
  LEN nezhodu `name` (vyrobí `product_name_conflict`); nezhodu `supplier` medzi
  riadkami toho istého `productKey` nekontroluje vôbec — vyhráva ten dodávateľ,
  ktorý sa v exporte objaví PRVÝ, ostatné sa ticho zahodia. Žiadny anomáliový
  druh preň dnes neexistuje. Párovanie produktov v neskoršej fáze bude kľúčovať
  podľa dodávateľa, takže toto pravidlo je dôležité poznať VOPRED — ak sa niekedy
  pridá `ingestIssueKind` pre konflikt dodávateľa, riaď sa rovnakým vzorom ako
  `product_name_conflict`.
- **Testy nikdy nesťahujú zo Shoptetu.** Sťahovanie je za `ExportFetcher`, testy dodajú
  vlastný. Fixtúra `apps/api/src/modules/catalog/fixtures/shoptet-sample.csv` je 35
  riadkov vyrezaných z reálneho exportu (celé skupiny 40237, 40269, 40287, 60055, 278,
  60035, BR1611, 4859), v cp1250 a s pôvodnou hlavičkou. Fixtúra má 35 riadkov, takže
  testy aj `scripts/e2e-setup.ts` posúvajú limity brány (`minByteSize: 1_000`,
  `absoluteMinRows: 10`) — pomer 0,8 zostáva rovnaký ako v produkcii.
- **Bezpečná úprava JEDNÉHO poľa vo fixtúre (issue 62 — potreboval nový
  `supplier` pre jeden rezervný variant, "60055/10") je BYTE-FOR-BYTE, nikdy
  read-decode-write celého súboru.** Fixtúra má NEROVNOMERNÉ kvótovanie:
  hlavičkový riadok je BEZ úvodzoviek (`code;pairCode;name;...`), ale KAŽDÝ
  dátový riadok má KAŽDÉ pole zacitované (`"60055/10";"77";...`, aj polia bez
  špeciálnych znakov) — `csv.writer(..., quoting=csv.QUOTE_ALL)` nad celým
  súborom by preto ticho pridalo úvodzovky aj do hlavičky a rozišlo by sa od
  bajtovej zhody. Bezpečný postup (python3, mimo appky): `csv.reader` cez
  `cp1250`-dekódovaný text nájde cieľový riadok podľa `row[0] == kód`,
  `csv.writer(..., quoting=csv.QUOTE_ALL, lineterminator='\r\n')` serializuje
  LEN TEN JEDEN riadok naspäť (cp1250-encoded), over `raw.count(old_bytes) ==
  1` PRED nahradením (dôkaz, že sa serializovaná podoba riadku zhoduje s tým,
  čo je skutočne v súbore, a že je v súbore JEDINÝ raz) a `raw.replace(old,
  new)` len na surových bajtoch — nikdy neprepisuj celý dekódovaný text a
  neukladaj ho späť ako celok. Pri výbere KTORÝ nepoužitý variant zmeniť:
  over `grep`-om, že jeho kód sa nikde v `apps/api/src/**/*.test.ts` ani
  `apps/api/tests/**/*.test.ts` nespomína menovite (`60055/10` bol dovtedy
  úplne netestovaný, na rozdiel od `60055/8`, ktorý map-row.test.ts používa).
- **Import beží v jednej transakcii po dávkach 500 riadkov.** Väčšia dávka narazí na
  limit 65 535 parametrov na príkaz v protokole Postgresu (tabuľka `variant` má
  25 stĺpcov po pridaní `guid`, review task-5-fix-1). Ako PRVÝ príkaz v transakcii
  beží `pg_advisory_xact_lock` s jedným pevným kľúčom — serializuje VŠETKY súbežné
  importy voči tejto databáze, nielen tie s rovnakým obsahom (review task-5-fix-1) —
  bez neho by dva súbežné importy RÔZNYCH bajtov mohli navzájom prepísať
  `missing_since` značenie toho druhého.
- **Idempotencia je na sha256 obsahu** cez čiastočný unikátny index
  `catalog_snapshot_accepted_sha_uq` (len `verdict = 'accepted'`). Odmietnuté snapshoty
  sa smú opakovať — prázdny export sa môže stiahnuť koľkokrát chce a každý pokus má
  zostať zapísaný. Súbežný import ROVNAKÉHO obsahu, ktorý napriek zámku vyššie stihne
  naraziť na tento index, sa prekladá na normálny `duplicate` výsledok, nikdy na
  uniknutú výnimku (review task-5-fix-1). Zlyhanie materializácie UPROSTRED
  transakcie (ROLLBACK) zapíše samostatný `rejected` dôkazový záznam s tým istým
  `content_sha256`/`raw_path` — inak by uložené surové bajty (zapísané PRED
  transakciou) zostali navždy bez záznamu, čo by naň ukazoval (review task-5-fix-1).
- **Variant, ktorý zmizne z exportu, sa NEMAŽE** — nastaví sa `missing_since`. Keď sa
  vráti, `missing_since` sa vynuluje v tom istom UPSERTe.
- **Surové bajty nie sú v Postgrese.** Ležia gzipnuté v `CATALOG_RAW_DIR` (od
  presunu appky — issue 366 — na `forestshop-dev` docker zväzok `catalog-raw`,
  živo overené `docker volume ls`/`docker inspect` 12. 8. 2026, issue 371:
  `forestshop_catalog-raw`), v databáze je len `raw_path` + `content_sha256`.
  `pg_dump` ich teda NEZAHŔŇA — a nemusí, odvodený katalóg je celý v databáze.
  Retencia (`pnpm catalog:prune-raw`): prijaté staršie než 14 dní (skrátené z 30
  v issue 184 súčasne s prechodom importu na hodinovú kadenciu — viac
  snapshotov/deň, box na 98 % disku) prídu o súbor, odmietnuté si ho
  nechávajú navždy, posledný prijatý sa nemaže nikdy. `pruneRawSnapshots`
  (`raw-store.ts`) pracuje LEN cez riadky databázy — nikdy neprechádza adresár na
  disku — takže osirotený súbor bez zodpovedajúceho riadku nikdy nezmaže ani naň
  nenarazí, a `rm(..., { force: true })` mlčky prežije aj súbor, ktorý na disku už
  chýba (napr. zmazaný mimo appky).
- **CLI vstupné body (`pnpm catalog:ingest`, `pnpm catalog:prune-raw`) hlásia
  poctivo.** `catalog:ingest` končí nenulovým exit kódom LEN pri `rejected` verdikte
  (nikdy pri `duplicate` — to je legitímny no-op úspech, katalóg je aktuálny);
  operátor sa má spoliehať na `$?`, nie len na text výstupu (final-wave-b, položka
  1 — pripnuté testom, ktorý skutočný skript spúšťa ako podproces cez `tsx`, nie
  len funkciu pod ním). Obe skripty vypisujú jednu ľudskú slovenskú vetu AJ jeden
  JSON riadok (strojovo spracovateľný) — bez nastaveného `SHOPTET_EXPORT_URL`
  skript zlyhá nahlas hneď na štarte, nikdy ticho.
- **`catalog:prune-raw` má DVE kópie, zámerne — `scripts/catalog-prune-raw.ts` je
  len tenký alias.** Kanonická implementácia žije v `apps/api/src/cli/
  catalog-prune-raw.ts` (súčasť `apps/api`'s vlastného `tsc -b`), skompiluje sa
  do `apps/api/dist/cli/catalog-prune-raw.js` a BEŽÍ V PRODUKCII (`.claude/rules/
  deploy.md`) — `docker compose -f docker-compose.prod.yml exec app node
  apps/api/dist/cli/catalog-prune-raw.js` (bez `-f docker-compose.prod.yml` by
  compose na dev2 siahol po vývojovom `docker-compose.yml`). Overené naživo na
  dev2 2026-07-29 po nasadení v0.2.0: `Zmazaných surových súborov: 0 (staršie
  než 30 dní).` + `{"removed":0}` — historický záznam behu spred issue 184
  (dobová hodnota `KEEP_DAYS = 30`, odvtedy 14, viď vyššie). Dôvod: dev2 má `scripts/` len ako `rsync`-nutú kópiu BEZ
  `node_modules` (final-wave-b, položka 2), takže `tsx scripts/catalog-prune-raw.ts`
  tam nemá ako bežať — bez skompilovanej verzie v obraze retencia v produkcii
  nemala žiadny spôsob spustenia a `catalog-raw` zväzok rástol donekonečna.
  `catalog:ingest` má od issue 611 rovnaký vzor (`src/cli/catalog-ingest.ts`),
  lebo jednorazové `--accept-shrink` musí ísť spustiť priamo v kontajneri.
- **`SHOPTET_EXPORT_URL` je tajomstvo** (prihlasovací `hash` je v query parametri). Do
  databázy ani do logov nesmie ísť celá — vždy cez `redactUrl`. V repe nikdy nie je.
  Pôvodne na dev2 nebolo nastavené (issue #8) — appka bez neho beží ďalej (premenná je
  v `env.ts` `.optional()`), len ručný import vráti 503. **Na `forestshop-dev` JE
  nastavené** (živo overené priamo v bežiacom kontajneri 12. 8. 2026, issue 371 —
  premenná je prítomná, hodnota sa neoveruje/nevypisuje, per
  `.claude/rules/sensitive-values.md`).
- **`redactUrl` (`fetcher.ts`) prekrýva ALLOWLISTOM, nie denylistom** (review
  final-wave-a, položka 2) — prekryje HODNOTU KAŽDÉHO query parametra okrem
  malého zoznamu známych neškodných (`patternId`, `partnerId`); pôvodne to
  bolo naopak (prekrýval sa len parameter menom presne `hash`). Nový export s
  prihlasovacím údajom pod INÝM menom parametra sa tak prekryje automaticky —
  nikdy nepridávaj ďalší parameter do allowlistu bez istoty, že nenesie
  tajomstvo.
- **`fetcher.ts`'s `readBounded` číta telo odpovede PO ČASTIACH cez
  `response.body.getReader()`, nikdy `Buffer.from(await
  response.arrayBuffer())`** — to druhé by celé telo najprv zbufferovalo bez
  ohľadu na strop (`DEFAULT_MAX_EXPORT_BYTES`, 200 MB voči reálnemu ~57 MB
  exportu), takže by strop kontroloval AŽ PO vyčerpaní pamäte. Typovací
  detail: bez `dom` libu (`tsconfig`'s `"types": ["node"]`) je
  `Response.body` typovaný cez `undici-types` ako `ReadableStream` BEZ
  generika (efektívne `<any>`) — `getReader()` treba pretypovať na
  `ReadableStreamDefaultReader<Uint8Array>`, inak ESLint hlási
  `@typescript-eslint/no-unsafe-*` na každom `value`/`byteLength`.
- **`internalNote` (odkaz na dodávateľa) je vlastnosť PRODUKTU, `externalCode`
  (kód u dodávateľa) je vlastnosť VARIANTU — overené priamo na reálnom
  exporte, nie predpoklad (issue 67).** Nad 14 014 riadkami: `internalNote`
  bolo v rámci JEDNÉHO `guid` vždy zhodné (0 zo 4 519 produktov malo viac než
  jednu hodnotu) → ide do `product.internal_note` (rovnaká first-wins cesta
  ako `supplier`, `ingest.ts`'s `productValues` mapa). `externalCode` sa
  naopak medzi veľkosťami TOHO ISTÉHO produktu bežne LÍŠI (napr. jeden
  produkt mal `AJ26-L`/`AJ26-M`/`AJ26-S`/`AJ26-XL`) → ide priamo do
  `variant.external_code`, rovnako ako `pairCode`. Extrakcia URL z
  `internalNote` (tri tvary: holý odkaz / odkaz s popisom / žiadny odkaz) je
  ČISTÁ funkcia `modules/catalog/supplier-link.ts`, volaná AŽ pri čítaní
  (`orders/queries.ts`, `orders/mail.ts`) — žiadny ďalší odvodený stĺpec.
  Test na KAŽDÉ ďalšie nové pole z exportu, o ktorom nie je jasné, či patrí
  produktu alebo variantu: over na reálnych dátach (`python3` + `csv.DictReader`
  nad `parovanie_produktov/data/backups/export_*.csv`, READ-ONLY), nikdy
  nehádaj z názvu stĺpca.
- **`internalNote` smie niesť ĽUBOVOĽNÝ text — odkaz na dodávateľa je ten,
  ktorý stojí SÁM na vlastnom riadku** (pred ním aj za ním prázdne riadky
  alebo iný text). `extractSupplierLink` berie prvý taký riadok
  (`OWN_LINE_URL_RE`), až bez neho prvý odkaz kdekoľvek (staré tvary
  `Dodávateľ: X - https://...`). SQL náprotivok `supplierLinkFromTextSql`
  (`orders/effective-supplier-link.ts`, `(?n)` riadkový režim) MUSÍ ostať
  zhodný, inak sa rozíde kľúč `supplier_stock.link`. Zápis späť do Shoptetu
  (`select-changes.ts`, `select-variant-links.ts`) posiela CELÚ poznámku
  produktu (`products.internalNote` z posledného importu), v ktorej
  `setSupplierLinkInNote` nahradí LEN PRVÝ odkaz v zmysle `extractSupplierLink`
  (riadok s holým odkazom, inak prvý odkaz kdekoľvek) — bežné tvary
  `<URL> AGENT|2026-12-03` (7 160 riadkov exportu 3. 12. 2026) si značku
  nechajú; bez odkazu sa odkaz vloží na ZAČIATOK (`<URL> <pôvodný text>`,
  napr. `tthunt.sk AGENT|2026-12-03`, 2 157 riadkov). Nikdy holý odkaz, ktorý
  by zvyšok poznámky zmazal. Známe obmedzenie: poznámka je z posledného
  hodinového importu — ručná zmena v Shoptete medzi importom a zápisom sa
  prepíše.
- **Orezávanie koncovej interpunkcie z extrahovanej URL (`supplier-link.ts`)
  NESMIE orezať zatváraciu zátvorku naslepo — tá môže byť SÚČASŤOU samotnej
  URL** (issue 72: `https://shop.example.com/a_(b)` je reálny tvar URL, nie
  len "(pozri https://...)" obalený odkaz). Riešenie: `trimTrailingPunctuation()`
  ráta výskyty otváracej/zatváracej zátvorky KAŽDÉHO typu (`()`, `[]`, `{}`)
  priamo v kandidátnej URL a zatváraciu orezáva LEN keď sú nevyvážené (viac
  zatváracích než otváracích — vtedy vieme, že bola prevzatá z obalujúceho
  textu). Zámerné zjednodušenie: počet výskytov, nie poradie/zásobník —
  nerozlíši osamotenú `)` PRED skutočným párom (`"https://x.com/)a(b)"`), čo
  sa v reálnych `internalNote` tvaroch (bodka/zátvorka vždy AŽ za odkazom)
  nevyskytuje. Pri pridávaní ĎALŠIEHO typu koncovej interpunkcie/zátvorky do
  tejto funkcie vždy over na reálnom skladovom pare (napr. z `huntingshop.eu`)
  cez `python3` + `csv.DictReader`, nie len na vymyslenom príklade.
