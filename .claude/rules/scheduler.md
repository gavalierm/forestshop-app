---
paths:
  - "apps/api/src/modules/scheduler/**"
  - "apps/api/src/db/schema-scheduler.ts"
  - "apps/api/src/http/scheduler-routes.ts"
  - "apps/web/src/schedulerApi.ts"
  - "apps/web/src/components/SchedulerSection.tsx"
  - "apps/web/src/components/SyncSection.tsx"
  - "apps/web/src/syncStatus.ts"
---

# Plánovač úloh (F2)

- **Pridanie ŠTVRTEJ naplánovanej úlohy = jedna nová `ScheduledJob` v
  `modules/scheduler/jobs.ts` + jeden riadok v `index.ts`'s
  `startScheduler(db, [...])` zozname + jeden riadok v `apps/web/src/
  schedulerLabels.ts`'s `JOB_LABELS`.** Tretí krok sa oddeľuje ĽAHKO —
  žiadny typecheck/build ho nevynúti (mapa má fallback na surový
  `jobName`), takže appka bez neho ticho ukazuje technický názov namiesto
  slovenského popisu v "Plánovač"/"Sync zo Shoptetu"'s histórii behov.
  Stalo sa to UŽ DVAKRÁT (issue 185 pre štyri joby naraz, issue 387 pre
  `pairing-search`) — pri KAŽDOM ďalšom novom jobe (naplánovanom AJ
  čisto manuálnom "Spustiť teraz") skontroluj `JOB_LABELS` HNEĎ vedľa
  týchto dvoch krokov, nie až keď si niekto všimne surový názov na
  obrazovke. Job's `run(db, now)` MUSÍ volať
  existujúcu, už otestovanú business-logickú funkciu (rovnaký vzor ako
  `catalogImportJob`/`pruneRawExportsJob`/`sessionCleanupJob`) — scheduler
  sám žiadnu doménovú logiku nemá a nemá ju ani získať. `run()` nikdy
  nezachytáva vlastné výnimky — necháva ich prejsť, `scheduler.ts`'s
  `executeJob` ich odchytí a zapíše ako `job_run.status = "failure"`.
- **Rozvrh je diskriminovaná únia `Schedule = DailySchedule | HourlySchedule |
  EveryMinutesSchedule` (`kind: "daily" | "hourly" | "everyMinutes"`,
  `types.ts`), žiadny cron výraz.** **`everyMinutes` (issue 589):** perióda =
  N-minútové okno UTC zarovnané na epochu (`minutes: 15` → :00/:15/:30/:45),
  `periodKey` = poradové číslo okna; splatná HNEĎ v novom okne (žiadna cieľová
  minúta), v tom istom okne len raz. `minutes` MUSÍ byť celé číslo deliace 60 —
  inak `startScheduler` vyhodí PRI ŠTARTE appky (zámerne nie až v `tick()`: výnimka
  z `isDue` vnútri jeho transakcie by zablokovala AJ ostatné joby). Tick beží
  každých 5 min, takže 15-min job sa reálne spustí v prvom ticku okna (posun
  0-5 min, rovnako ako `hourly`). `isDue()`
  (`scheduler.ts`) je čistá funkcia — periodizuje podľa `kind`. **`daily`:
  MIESTNY (Europe/Bratislava) kalendárny deň + miestna hodina/minúta (issue
  293 — predtým doslovné UTC, appka aj kontajner bežali bez nastaveného
  pásma, takže úloha nastavená na 7:00 reálne behala až o 9:00/8:00
  slovenského času; `hourUtc`/`minuteUtc` sú odvtedy premenované na
  `hourLocal`/`minuteLocal`, aby meno sedelo s tým, ako sa hodnota
  interpretuje).** `hourly`: ZOSTÁVA podľa UTC dňa+hodiny (#115), ZÁMERNE
  nelokalizované — hodinový job nemá cieľovú hodinu (beží každú hodinu),
  lokalizácia by v deň prechodu na zimný čas (opakovaná miestna hodina
  02:00-03:00) spôsobila falošné preskočenie skutočného behu; minúta v
  rámci hodiny je pre tento časový pás (vždy celohodinový offset) rovnaká v
  UTC aj v miestnom čase, netreba ju prepočítavať. Nová `daily` úloha
  dostáva vlastný `{ kind: "daily", hourLocal, minuteLocal }` (SLOVENSKÝ
  čas, nie UTC); zvoľ ho aspoň 15 min od existujúcich `daily` úloh, aby sa
  neprekrývali zbytočne (nie je to tvrdá závislosť, len aby operátor v
  logoch/`job_run` vedel odlíšiť poradie). Nová `hourly` úloha dostáva
  `{ kind: "hourly", minuteUtc }` — nemá `hourLocal`/`hourUtc`,
  beží v KAŽDEJ UTC hodine. Dnes zaregistrované: **:20 KAŽDÚ hodinu import
  katalógu** (`catalogImportJob`, `hourly` od issue 184, pôvodne `daily`
  01:00 — zmerané trvanie behu 19.5-22.9 s, zanedbateľné), 01:15 mazanie
  surových exportov katalógu (`daily`, retencia skrátená z 30 na 14 dní v
  issue 184 — hodinový import produkuje viac snapshotov, box je na 98 %
  disku), 01:30 mazanie relácií (`daily`), KAŽDÝCH 15 MIN import
  objednávok (`ordersImportJob`, `everyMinutes: 15` od issue 589, predtým
  `hourly` :45 #115, pôvodne `daily` #22),
  02:10 mazanie surových exportov objednávok (`pruneRawOrdersJob`, `daily`,
  #28 — NIE 02:00, pozri poznámku o jarnom prechode nižšie), :50 KAŽDÚ
  hodinu spätný zápis odkazov na dodávateľa do Shoptetu
  (`shoptetWritebackJob`, `hourly`, issue 122 — pôvodne mimo kolízie s `:45`;
  od issue 589 sa s 15-min importom stretne v okne :45, neprekáža — 3-4 s beh,
  vlastné zámky, tick ich púšťa postupne), :55
  KAŽDÚ hodinu spätný zápis poznámky objednávky do Shoptetu
  (`orderNoteWritebackJob`, `hourly`, issue 123 — mimo kolízie s `:45`/`:50`).
  `:20` (katalóg) je zámerne aspoň 25 min od hodinových susedov (25 min k
  `:55` predošlej hodiny, 30 min k `:50`); od issue 589 beží import objednávok
  aj v oknách `:15`/`:30` (5-10 min od katalógu) — neprekáža: iný zámok
  (787_878_003 vs. 787_878_001), 3-4 s beh, a ak sú oba splatné v tom istom
  ticku, tick ich spustí postupne, nie súbežne. Pridanie ďalšieho `kind` (napr.
  "weekly") by znamenalo rozšíriť `periodKey()` (`scheduler.ts`) o ďalšiu
  vetvu — rovnaký vzor ako `hourly`.
- **Nová `daily` úloha sa NIKDY nesmie naplánovať PRESNE na jarný prechod na
  letný čas v Europe/Bratislava — miestne `hourLocal: 2, minuteLocal: 0`
  (posledná marcová nedeľa) je okamih, keď 02:00 v tú noc VÔBEC
  NEEXISTUJE (hodiny skočia z 01:59 rovno na 03:00).** Nie je to bug — job
  sa spustí korektne hneď, ako miestny čas dosiahne 03:00 (`isDue()`) — ale
  ten JEDEN deň v roku beh ticho omešká asi o hodinu, bez akéhokoľvek
  signálu operátorovi. Zistené code review na issue 293 (`pruneRawOrdersJob`
  bolo pôvodne presne na `hourLocal: 2, minuteLocal: 0`) — fix bol posunúť
  minútu mimo hranice (`minuteLocal: 10`), nie hodinu. Pri KAŽDEJ ďalšej
  `daily` úlohe naplánovanej na 02:00-02:59 (alebo na hraničný čas v inom
  pásme, ak appka niekedy pridá druhé pásmo): vyhni sa `minuteLocal: 0`
  presne na tejto hodine, alebo zvoľ inú hodinu úplne.
- **Job NEPOTREBUJE vlastný advisory zámok, keď buď (a) volaná business
  funkcia už berie svoj vlastný vnútri seba** (`catalogImportJob`/
  `ordersImportJob` → `ingestCatalog`/`ingestOrders`), **alebo (b) sa vôbec
  nedotýka databázy** (`pruneRawOrdersJob` → čisto súborová `pruneRawOrders`,
  #28) — `tick()`'s `SCHEDULER_ADVISORY_LOCK_KEY` už serializuje samotné
  vloženie "running" riadku, viac netreba.
- **Nová advisory zámok kľúč VŽDY over proti existujúcim, nikdy nehádaj.**
  `pg_advisory_lock`/`pg_advisory_xact_lock` zdieľajú JEDEN priestor kľúčov
  bez ohľadu na funkciu (rovnaké upozornenie ako `testing.md`). Dnes
  obsadené: `787_878_001` (`INGEST_ADVISORY_LOCK_KEY`, `catalog/ingest.ts`),
  `787_878_002` (`SCHEDULER_ADVISORY_LOCK_KEY`, `scheduler.ts`),
  `787_878_003` (`INGEST_ORDERS_ADVISORY_LOCK_KEY`, `orders/ingest.ts`, #21),
  `787_878_100` (`TEST_DB_ISOLATION_LOCK_KEY`, `tests/helpers/db.ts`),
  `787_878_101` (`TEST_RUN_NOW_LOCK_KEY`, `tests/run-now.integration.test.ts`,
  issue 413 — vlastný testovací kľúč pre `startRunNow`u priame testy, mimo
  produkčného rozsahu presne ako `787_878_100`), `787_878_102`
  (`TEST_RUN_NOW_TALLY_LOCK_KEY`, `tests/scheduler-shoptet-tally.integration.test.ts`,
  issue 598), `787_878_010` (`SHOP_SITEMAP_RUN_LOCK_KEY`, issue 402),
  `787_878_011` (`STOCK_WRITE_LOCK_KEY`, `shoptet-writeback/supplier-warehouse.ts`
  — spoločný zámok zápisu zásoby do Shoptetu: restock ho berie VNÚTRI
  `RESTOCK_RUN_LOCK_KEY`, stavový zápis sám; poradie zámkov je preto vždy
  restock → zásoba, nikdy naopak),
  `787_878_004` (`POSTA_UNCOLLECTED_RUN_LOCK_KEY`, `posta-uncollected/run.ts`,
  issue 172 — pozri nižšie), `787_878_005` (`ORDER_REMINDER_RUN_LOCK_KEY`,
  `order-reminder/constants.ts`, issue 173), `787_878_006`
  (`NEDOSTUPNE_SEND_LOCK_KEY`, `nedostupne/constants.ts`, issue 176 —
  serializuje jedno odoslanie, tento modul nemá naplánovaný beh),
  `787_878_007` (`SUPPLIER_STOCK_RUN_LOCK_KEY`, `supplier-stock/constants.ts`,
  issue 212), `787_878_008` (`RESTOCK_RUN_LOCK_KEY`, `restock/constants.ts`,
  issue 213), `787_878_009` (`PAIRING_SEARCH_RUN_LOCK_KEY`,
  `pairing-search/constants.ts`, issue 387 E3 — **tento zoznam bol PRED
  touto opravou zastaraný a nezahŕňal `007`/`008` vôbec** — E3's návrh aj
  zadanie preto omylom menovali `007` ako "voľný", hoci už mesiace patril
  `supplier-stock`u; review na E3 to našlo predtým, než sa dostalo do
  produkcie. Over TOTO CELÉ znenie (nielen posledné číslo) pred pridaním
  ĎALŠIEHO kľúča — zastaraný zoznam je presne to, čo spôsobilo túto
  kolíziu).
  `ordersImportJob`/`pruneRawOrdersJob` (#22/#28) nepridali žiadny nový kľúč
  (pozri bod vyššie). `shoptetWritebackJob` (issue 122) tiež žiadny nepridal
  — v tomto tickete niet manuálneho HTTP triggeru na tú istú prácu (na
  rozdiel od `catalogImportJob`/`ordersImportJob`, ktoré preto majú svoj
  vlastný zámok VNÚTRI `ingestCatalog`/`ingestOrders`), takže scheduler
  tick()'s vlastný zámok (bod nižšie) stačí.
- **`postaUncollectedJob` (issue 172) MÁ manuálny HTTP trigger ("Spustiť
  teraz") na TÚ ISTÚ prácu ako naplánovaný denný beh — presne ako
  `catalogImportJob`/`ordersImportJob`, dostáva preto VLASTNÝ zámok VNÚTRI
  `runPostaUncollected` (`POSTA_UNCOLLECTED_RUN_LOCK_KEY`).** Na rozdiel od
  tamtých dvoch je to `pg_advisory_lock` (session-scoped, na vlastnom
  vyhradenom pripojení z poolu, `db.$client.connect()`) — nie
  `pg_advisory_xact_lock` v transakcii: beh robí desiatky sekvenčných
  sieťových volaní na posta.sk (per zásielka), a držať jednu DB transakciu
  otvorenú počas nich by zbytočne zaťažovalo connection pool. Bez tohto
  zámku by dva prekrývajúce sa behy (dvaja manažéri klikli "Spustiť teraz"
  súčasne, alebo ručný klik sa prekryl s 09:00 Europe/Bratislava naplánovaným
  behom) mohli OBA prečítať ten istý predošlý `notifyCount` pred zápisom a poslať
  DUPLICITNÝ eskalačný e-mail zákazníkovi (review na PR 177 — nájdené pred
  mergom, nie testom).
- **`tick()`'s zámok chráni LEN kontrolu splatnosti + vloženie "running"
  riadku, NIE celý beh úlohy.** `job.run()` beží AŽ PO commite transakcie so
  zámkom, mimo neho — dlho bežiaci job (napr. 54 MB import katalógu) tak
  zámok nedrží počas celého behu. Splatnosť sa odvodzuje VÝLUČNE z
  perzistovaného `job_run` (posledný riadok danej úlohy podľa
  `started_at`), nikdy z pamäte procesu — to je čo robí scheduler odolný
  voči reštartu kontajnera aj druhej replike appky bez akejkoľvek
  distribuovanej koordinácie navyše.
- **`job_run` musí byť v TRUNCATE zozname oboch test-setup miest** —
  `apps/api/tests/helpers/db.ts` (integration testy) AJ
  `scripts/e2e-setup.ts` (e2e) — inak sa staré riadky naťahujú medzi behmi
  (žiadny FK problém, tabuľka na nič neukazuje, len poradie v TRUNCATE
  zozname je nutné udržiavať ručne).
- **Typ zdieľaný medzi `http/` a `modules/scheduler/` patrí do `modules/`,
  nikdy do `http/`.** `RunIngest` pôvodne žil v `http/catalog-routes.ts`;
  `modules/scheduler/jobs.ts` ho potrebovalo tiež, čo by vytvorilo
  `modules → http` závislosť opačným smerom, než je v repe bežné (`http`
  závisí od `modules`, nikdy naopak). Presunuté do `modules/catalog/
  ingest.ts` vedľa `CatalogIngestResult`, `catalog-routes.ts` ho odtiaľ
  len re-exportuje. Rovnaký test pri KAŽDOM ďalšom type zdieľanom medzi
  vrstvami: ktorá vrstva ho logicky vlastní?
- **"Spustiť teraz" (manuálny HTTP trigger) je od issue 413 ASYNC pre
  VŠETKÝCH šesť automatizácií s `job_run`-based stavom** (`shop-sitemap`,
  `pairing-search`, `posta-uncollected`, `order-reminder`, `supplier-stock`,
  `restock`) — **PRED touto zmenou bol synchrónny, zámerne a zdokumentovane
  (issue 387's "appka NEMÁ v sebe žiadny background/fire-and-forget vzor
  pre run-now"), kým prvý ostrý ~72-min beh (`supplier-stock`) a opakovaný
  ~21-min beh (`pairing-search`) neukázali, že Cloudflare tunel's ~100s
  proxy timeout (`.claude/rules/deploy.md`) spôsobuje klientsky HTTP 524 +
  ZOPAKOVANÝ POST od klienta/proxy — a druhý pokus predtým ČAKAL (blokujúci
  `pg_advisory_lock` vnútri `runXxx()`) na uvoľnenie zámku prvým behom a
  POTOM spustil DRUHÝ, úplne zbytočný beh** (naživo pozorované na
  shop-sitemap, issue 402: 08:55 aj 09:01 v ten istý deň). **Nový vzor
  (`modules/scheduler/run-now.ts`'s `startRunNow`, zdieľaný naprieč
  všetkými šiestimi):** `pg_try_advisory_lock` (NEBLOKUJÚCI) — keď zámok
  drží niekto iný, HNEĎ 200 `{error: "Beh už prebieha…"}` (nikdy 4xx/5xx,
  `.claude/rules/testing.md`'s "bežný doménový výsledok" disciplína) BEZ
  vloženia `job_run` riadku a BEZ volania `run()`; keď zámok získa, vloží
  "running" riadok, vráti 202 `{ok:true, started:true}` HNEĎ a `run()`
  spustí BEZ `await`-u v HTTP handleri (fire-and-forget) — zámok DRŽÍ PO
  CELÝ ČAS behu (nie peek-a-pusti), takže `run()` MUSÍ byť "odomknutý"
  jadrový variant (`runXxxLocked`, teraz `export`-nutý zo všetkých šiestich
  `run.ts` súborov) — inak by si vnútri seba skúsil vziať TEN ISTÝ zámok
  znova (na inom pripojení) a deadlockol by proti `startRunNow`, čo ho už
  drží. NAPLÁNOVANÝ beh (`scheduler/jobs.ts` cez `index.ts`) POUŽÍVA
  NEZMENENÝ pôvodný `runXxx()` export (vlastný zámok dnu) — scheduler↔
  run-now serializácia (druhý sa ČAKAJÚCO zaradí) ostáva pre TÚTO cestu
  úplne nedotknutá. Frontend (4 zo 6 majú tlačidlo — `pairing-search`/
  `shop-sitemap` nemajú vlastné UI) prestal čítať výsledok priamo z POST
  odpovede a namiesto toho volá zdieľaný `apps/web/src/pollJobRun.ts`'s
  `pollUntilJobDone` (opakovaný `fetchXxxStatus()`, kým `lastRun.status
  === "running"`, ohraničené ~2 min) — presne rovnaký DRY dôvod ako
  `useLoadMore.ts` (issue 337). **Ďalšia budúca automatizácia s manuálnym
  HTTP run-now triggerom** (nová `{X}_RUN_LOCK_KEY` + `job_run` vzor) MÁ
  ísť ROVNO cez `startRunNow` (export-ni `runXxxLocked`, volaj `startRunNow`
  z routes súboru) — nikdy nekopíruj pôvodný pred-413 `runAndRecord` vzor,
  ten je odstránený zo všetkých šiestich `http/*-routes.ts` súborov.
- **Osirotené `job_run` riadky (appka reštart/deploy zabije rozbehnutý beh,
  `status='running'` ostane navždy — issue 413, nález b) sa čistia
  `modules/scheduler/startup-cleanup.ts`'s `cleanOrphanedJobRuns`, volanou
  RAZ z `index.ts` HNEĎ PO migráciách, PRED `createApp`/`startScheduler`/
  `serve()`.** `UPDATE job_run SET status='failure' WHERE status='running'
  AND started_at < <čas štartu procesu>` — appka beží vždy ako PRESNE JEDNA
  inštancia (`.claude/rules/database.md`), takže "running" riadok STARŠÍ
  než štart TOHOTO procesu patrí nevyhnutne MŔTVEMU procesu; poradie v
  `index.ts` (cleanup PRED čímkoľvek, čo by mohlo vložiť NOVÝ riadok)
  garantuje nulový race. Platí VŠEOBECNE pre KAŽDÝ job (plánovaný aj
  run-now), nielen tých šesť s manuálnym HTTP triggerom.
- **Každý krok medzi `pg_try_advisory_lock`-om a bodom, kde je uvoľnenie
  zámku GARANTOVANÉ cez `.finally()` (`startRunNow`, `run-now.ts`), musí
  mať VLASTNÝ `try/catch` uvoľňujúci zámok pred `throw`/`return` — inak
  zámok ostane držaný NAVŽDY.** Dva takéto nálezy počas review issue 413
  (oba opravené, oba s regresným testom): (1) `db.insert(jobRuns)` vkladajúci
  "running" riadok — bez `try/catch` by jeho zlyhanie nechalo zámok
  navždy zablokovaný (aj pre NAPLÁNOVANÝ beh s tým istým kľúčom); (2)
  samotný ZÁPIS konečného stavu (`db.update(...)` v `.then()`'s success/
  failure vetve) — bez ochrany by jeho zlyhanie NEuniklo zámok (ten sa aj
  tak uvoľní v `.finally()`), ale nechalo by `job_run` riadok navždy
  `status: "running"`, hoci beh v skutočnosti dobehol; fix je
  `writeTerminalOutcome` helper, čo skúsi JEDEN núdzový zápis `failure` s
  vysvetľujúcou správou, keď hlavný zápis zlyhá. Test na KAŽDÝ ĎALŠÍ krok
  pridaný medzi zámok a garantované uvoľnenie: čo sa stane, ak TENTO krok
  vyhodí? Zámok aj riadok musia oba dosiahnuť definovaný koncový stav,
  nikdy nie "zostane visieť napospas".
- **HTTP-level test na "Spustiť teraz" endpoint NEPOTREBUJE fixtúru ani
  fake override, keď zdrojová funkcia má vlastný "0 kandidátov" skorý
  návrat PRED prvým dotykom reálnej externej závislosti** (Shoptet
  prihlásenie, sitemap fetch, search provider, dodávateľská stránka) —
  over to PRIAMO v zdrojovom kóde funkcie (nie predpokladom), potom stačí
  úplne PRÁZDNA `withCleanDb()` databáza. Issue 413 review nález: len 2 zo
  6 run-now trás mali skutočný `app.request()` test dokazujúci 202/busy
  kontrakt na HTTP úrovni (`order-reminder`/`posta-uncollected`-http.
  integration.test.ts) — `restock-run-now-http`/`shop-sitemap-run-now-http`/
  `pairing-search-run-now-http`.integration.test.ts (nové súbory) a
  `supplier-stock-http.integration.test.ts` (rozšírený, `boot()` dostal
  parameter role namiesto natvrdo "citanie") to doplnili presne týmto
  vzorom — žiadny z nich nikdy nedotkne živú tretiu stranu.

- **Vzor „job B po jobe A" = `afterRun` hák + `startRunNow`, NIE pevný časový
  posun (issue 561).** Keď job B (restock) musí bežať PO dobehnutí joba A
  (supplier-stock) a dĺžka A je premenlivá (od #552 enumerácie 122 min, po
  predfiltri menej, po pribúdajúcich hostoch viac), pevný slot „30 min po štarte
  A" je chyba: B bežal nad dátami zo včera. Riešenie: A dostane voliteľný
  `afterRun?(db, now)` hák, ktorý sa zavolá LEN po ÚSPECHU A (po zlyhaní nie —
  B nemá bežať nad neúplnými dátami); `index.ts` cez `afterRun` spustí B cez
  EXISTUJÚCI `startRunNow` (rovnaký mechanizmus ako tlačidlo „Spustiť teraz":
  neblokujúci `pg_try_advisory_lock`, vlastný `job_run` riadok, fire-and-forget).
  B tak dostane vlastný `job_run` záznam (viditeľnosť) a jeho `detail` nesie
  `trigger`, aby sa reťazený beh odlíšil od naplánovaného fallbacku. Reťaz
  MUSÍ volať ODOMKNUTÝ variant business funkcie (`runXxxLocked`), lebo
  `startRunNow` už drží advisory zámok (viď `run-now.ts` — inak deadlock).
  Naplánovaný slot B (04:50) OSTÁVA ako fallback pre prípad zlyhania A. Chyba
  v `afterRun` sa LOGUJE, nikdy nezhodí job A. Žiadny NOVÝ advisory zámok — reťaz
  znovupoužíva zámok joba B (787_878_008 pre restock).
  **Reťaz posiela vlastný `new Date()` do `startRunNow`, NIE tick-ové `now` joba
  A (issue 561, Nález 2, PROD 21. 9. 2026).** Job B štartuje AŽ po dobehnutí A
  (na PROD ~2 h po tick-u A), takže musí do `startRunNow` poslať `new Date()` —
  svoj skutočný čas štartu. `startRunNow` (`run-now.ts`) tento čas zapíše ako
  `job_run.started_at` joba B a odovzdá ho `run(now)`. S tick-ovým `now` joba A
  by riadok B vyzeral ako falošný ~2-hodinový beh (started_at = štart A) → zlý
  „Posledný beh" čas + zlá hláška „Beh už prebieha (spustený o …)".
- **`executeJob` (`scheduler.ts`) aj `startRunNow` (`run-now.ts`) obalia `run()`
  počítadlom požiadaviek na forestshop.sk (issue 598, `AsyncLocalStorage`,
  `modules/shoptet-http/request-tally.ts`) a nenulové počty pripíšu do
  `job_run.detail` — aj pri `failure` (vtedy `detail` = len počty).** Úloha, čo na
  e-shop nechodí, má detail bezo zmeny. Restock pri bloku Shoptetu plánuje vlastné
  opakovanie cez `startRunNow` (`restock-block-retry.ts`, `.claude/rules/shoptet-http.md`)
  — tretí spôsob spustenia restocku vedľa 04:50 slotu a reťaze po supplier-stocku.

- **Ranné okno bloku Shoptetu 04:00–08:30 (issue 598, ROZHODNUTÉ 16. 11. 2026):** denné joby,
  čo chodia na forestshop.sk alebo reťazia zápis do Shoptetu, v ňom nesmú štartovať —
  `supplier-stock` 01:00 (reťazený restock ~03:00), `restock` fallback 08:40. `shop-sitemap`
  je od 20. 11. 2026 ODSTRÁNENÝ (možnosť 1 — blok sa posunul s ním na 08:36, bol spúšťačom);
  jeho história v `job_run` ostáva, `listLatestJobRuns` ho skrýva cez `RETIRED_JOB_NAMES`
  (rovnako treba pridať každý ďalší odstránený job, inak Plánovač navždy ukazuje jeho posledný beh). `orders-import`/`catalog-import` (periodické) ostali, počas bloku ich drží ochranná
  pauza (`shoptet-http.md`). Nový denný job dotýkajúci sa e-shopu pridaj aj do
  `jobs-morning-window.test.ts`.
