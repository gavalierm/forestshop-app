---
paths:
  - "apps/api/src/modules/shoptet-http/**"
  - "apps/api/src/modules/scheduler/restock-block-retry.ts"
  - "apps/api/src/read-bounded.ts"
  - "apps/api/tests/restock-block-retry.integration.test.ts"
  - "apps/api/tests/scheduler-shoptet-tally.integration.test.ts"
---

# Požiadavky na forestshop.sk a blok Shoptetu (issue 598)

- **Od 21. 10. 2026 Shoptet WAF (openresty) každé ráno blokuje IP servera
  `forestshop-dev` — na KAŽDÚ požiadavku na forestshop.sk (verejné stránky,
  exporty s `hash=`, aj administráciu) vráti HTTP 403 so stránkou „Access
  temporarily blocked — … suspicious activity that looked like an attack“.**
  Okno ~04:15–08:00, 25. 10. ešte o 08:56. Spúšťač bol náš `shop-sitemap`
  (900 s sond každú noc, viď `shop-sitemap.md`), nie zmena našej prevádzky — Shoptet
  21. 10. sprísnil prah. **Dôkaz (17.–20. 11. 2026):** po presune sitemapy na 08:35
  sa blok posunul s ňou (začiatok 08:36–08:48, koniec ~12:30–13:00; stačilo ~15 jej
  požiadaviek), pred ňou všetko bez bloku → sitemap 20. 11. ODSTRÁNENÝ. Hádanie adries
  (sonda neexistujúcich stránok) Shoptet berie ako útok — nový fetcher nesmie
  skúšať/hádať adresy na forestshop.sk. Skutočná stránka je fixtúra
  `modules/shoptet-http/fixtures/shoptet-block-page.html` (IP nahradená 203.0.113.7).
- **KAŽDÝ HTTP fetcher na forestshop.sk ide cez `shoptetFetch(url, init, context)`
  (`modules/shoptet-http/fetch.ts`), nikdy priamy `fetch()`.** Dnes: feed `google.xml`, export katalógu, oba exporty objednávok.
  `shoptetFetch` (1) zmení blokovú stránku na `ShoptetBlockedError` so správou
  `shoptet_blocked: …` (bežnú 403/404 vráti nezmenenú — telo číta cez `clone()`,
  volajúci ho vie čítať ďalej), (2) započíta požiadavku do počítadla behu. URL sa
  nikdy neloguje (exporty nesú prihlasovací údaj), len `context`. Nový fetcher na
  e-shop = `shoptetFetch`, inak ho blok aj počítadlo minú.
- **Rozpoznanie bloku stojí na PREDPONE správy `shoptet_blocked:`
  (`isShoptetBlockedError`/`isShoptetBlockedMessage`), nie len na `instanceof`.**
  Playwright prihlásenie (`shoptet-writeback/admin-login.ts`) beží v dieťa
  procese (`child-runner.ts`) a chyba k rodičovi prichádza len ako text. Rovnaká
  predpona v `job_run.error_message` je to, z čoho `restock-block-retry.ts`
  odvodzuje „posledný beh bol zablokovaný".
- **Ochranná pauza 60 min po bloku (`shoptet-http/backoff.ts`):** po skutočnej
  blokovej stránke `shoptetFetch` ani `guardShoptetAdminSession` (obal
  `runShoptetImportIsolated` a `runOrderNoteWritebackIsolated`, dieťa proces pauzu
  nevidí) nič neposielajú a hneď vyhodia `shoptet_blocked:`. Odmietnutie pauzu
  nepredlžuje, predĺži ju až nová skutočná bloková stránka. Platí aj pre ručné
  „Spustiť teraz". Stav je v pamäti procesu a reštart ho zmaže. Testy, ktoré v
  jednom súbore vyvolajú blok cez `shoptetFetch`, volajú `resetShoptetBackoff()`.
  Odmietnutie nesie predponu `shoptet_blocked:` (restock zopakuje), ale text hovorí
  „požiadavka sa neposlala" (`isShoptetBackoffMessage`) a do počtu pokusov na karte
  sa neráta. Čakajúce opakovanie má prednosť pred hranicou 12:00: karta vznikne až
  keď žiadne opakovanie nečaká.
- **Prihlásenie do administrácie iba pri vypršanej relácii (audit
  prihlasovania 15. 12. 2026, blok IP „we-have-registered-a-login-attack…“
  po sérii prihlásení):** Playwright relácie (CSV import, poznámky
  objednávok) načítajú uloženú reláciu (`storageState`) z
  `SHOPTET_ADMIN_SESSION_DIR` (prod: volume `shoptet-admin`) a po prihlásení
  ju uložia (`shoptet-writeback/admin-session-store.ts`). `loginToShoptetAdmin`
  sa prihlási iba keď /admin/ ukáže formulár, a iba keď záznam `logins.json`
  dovolí: medzi pokusmi 10 min, najviac 3 za hodinu, po neúspechu 24 h nič.
  `guardShoptetAdminSession` púšťa relácie po jednej, takže dve úlohy naraz
  nepošlú dve prihlásenia. Nová Playwright relácia do administrácie musí ísť
  cez `readStorageState`/`saveStorageState` a `guardShoptetAdminSession`.
  Pokus sa zapíše PRED odoslaním, takže sa ráta aj ten, po ktorom beh spadne.
  Chýbajúci formulár nestačí ako dôkaz platnej relácie: stránka „login attack“ ho
  tiež nemá, preto `loginToShoptetAdmin` kontroluje aj adresu (`/admin`). Nie je to
  `ShoptetBlockedError`, lebo ten na hodinu zastaví aj exporty objednávok.
  Po oprave hesla 24 h stopku zruší zmazanie `logins.json` z volume-u.
- **Blok uprostred relácie:** `runShoptetImport` pri zlyhaní po prihlásení aj pri
  prázdnom výsledku z Logu (bloková stránka v Logu nespadne, len nemá riadky) volá
  `throwIfShoptetBlockPage`, takže aj taký beh dostane `shoptet_blocked:` a opakovanie.
  Blok je len stav 403 poslednej navigácie (`watchMainFrameStatus`) s textom bloku,
  ten istý text na stránke so stavom 200 pauzu nespustí.
  Poznámky objednávok majú vlastnú slučku po objednávkach a túto kontrolu nemajú;
  najbližší hodinový beh narazí na blok už pri prihlásení.
- **Shoptet writeback pri bloku končí `job_run.status = success` s `status: failed`
  v detaile** (chybu mení na výsledok, aby linkový krok nezastavil stavový, viď
  `shoptet-writeback.md`). Blok v ňom ukáže `detail.shoptetBlocked`.
- **`job_run.detail` nesie `shoptetRequests` / `shoptetBlocked` /
  `shoptetAdminSessions`** (len nenulové; aj pri `failure`). Počítadlo je
  `AsyncLocalStorage` (`request-tally.ts`) — `scheduler.ts`'s `executeJob` aj
  `run-now.ts`'s `startRunNow` obalia `run()` VLASTNÝM počítadlom, takže reťaz
  spustená zvnútra iného behu (restock po supplier-stocku) sa nezapočíta rodičovi.
  Playwright relácie (`runShoptetImportIsolated`, `runOrderNoteWritebackIsolated`)
  sa počítajú ako `adminSessions` — požiadavky prehliadača v dieťa procese nie.
  Dopyt „kto zaťažuje e-shop": `select job_name, sum((detail->>'shoptetRequests')::int)
  from job_run where started_at > now()-interval '1 day' group by 1`.
- **`readBounded` žije v `src/read-bounded.ts`** (nie v `catalog/fetcher.ts`) —
  `shoptet-http/fetch.ts` ho potrebuje a `catalog/fetcher.ts` importuje
  `shoptet-http/fetch.ts`; ponechaný v katalógu by vyrobil cyklický import.
- **Restock pri bloku (`modules/scheduler/restock-block-retry.ts`):** zablokovaný
  beh (04:50, reťaz po supplier-stocku, aj samotné opakovanie) → `observe` naplánuje
  JEDNO opakovanie o 60 min (ďalšie zablokované behy v tom čase nové nepridávajú)
  cez `startRunNow` + `RESTOCK_RUN_LOCK_KEY` (`runRestockLockedFn`, odomknutý),
  `trigger: "retry-after-shoptet-block"`. Pred spustením si overí v `job_run`, že
  posledný restock je STÁLE zablokovaný (medzičasom úspešný beh → nič). Keď by
  ďalší pokus začal o 12:00 miestneho času alebo neskôr → karta
  `shoptet_blokovanie` (`upsertUpozornenie`, dedupKey `restock:shoptet-blokovane`,
  odkaz `/?tab=restock`). Úspešný beh (aj `nothing_to_do`) kartu zatvorí
  (`autoResolveByDedupKey`); vypnutý restock (`skip`) sa nepozoruje. VŠETKY štyri
  cesty (04:50, reťaz, opakovanie, ručné „Spustiť teraz" v `http/restock-routes.ts`
  cez `RestockRunDeps.observe`) idú cez `runObservedRestock` (`jobs.ts`) — review
  našiel, že ručný beh pôvodne obchádzal pozorovateľa: opakovanie, čo narazí na
  `busy` počas ručného behu, sa spolieha na to, že ručný beh výsledok pozoruje, inak
  by reťaz opakovaní skončila bez karty. Počet pokusov na karte = skoršie zablokované
  `job_run` riadky dnes + 1 (pozorovaný beh ešte nie je zapísaný ako failure).
  Budík je len v pamäti — `index.ts` po štarte volá `resume()`, ktorý ho obnoví z
  `job_run` (deploy počas okna opakovaní nič nestratí); po uplynutí okna `resume()`
  kartu ZNOVA NEZAKLADÁ (každý popoludňajší deploy by ju inak obnovil, po vybavení
  majiteľom dokonca založil novú). Shutdown zastaví budík spolu s plánovačom.
- **Testy nikdy nejdú na živý e-shop:** unit testy stubujú `fetch` cez
  `vi.stubGlobal` a vracajú `new Response(BLOCK_PAGE, {status: 403})`;
  `startShoptetFixture({ blocked: true })` (`tests/helpers/shoptet-fixture.ts`)
  vráti blokovú stránku na každú požiadavku pre Playwright test. Testovací kľúč
  zámku `787_878_102` (`scheduler-shoptet-tally.integration.test.ts`). Na boxe
  `forestshop-dev` (je to PROD a jeho IP je blokovaná) pri diagnostike najviac
  jedna-dve ručné požiadavky na forestshop.sk, mimo 04–08.
