---
paths:
  - "apps/api/src/modules/shoptet-writeback/**"
  - "apps/api/src/modules/shop-availability/**"
  - "apps/api/tests/shoptet-writeback-*.integration.test.ts"
  - "apps/api/tests/order-note-*.integration.test.ts"
  - "apps/api/tests/helpers/shoptet-fixture.ts"
  - "apps/api/tests/helpers/shoptet-order-detail-fixture.ts"
  - "Dockerfile"
---

# Shoptet spätný zápis (issue 122)

- **Reálne Shoptet admin cesty pre `www.forestshop.sk` (overené naživo pri
  návrhu #122):** prihlasovacia stránka JE `${SHOPTET_ADMIN_BASE_URL}/admin/`
  (žiadna samostatná `/login` cesta), import formulár
  `${base}/admin/import-produktov/`, log importov
  `${base}/admin/import-produktov/log/`. Zdroj: dry-run sesterského
  `parovanie_produktov`'s `scripts/shoptet_import.py` proti produkcii.
- **Úspešné aj neúspešné prihlásenie skončí na TEJ ISTEJ URL
  (`${base}/admin/`) — substring na URL ("/login") NEROZLÍŠI úspech od
  zlyhania pre tento konkrétny obchod.** Jediný spoľahlivý signál:
  prítomnosť prihlasovacieho formulára (placeholder "E-mail") PO odoslaní
  — ak je stále vidieť, prihlásenie zlyhalo. Rovnaký test pri akejkoľvek
  ďalšej automatizácii admin prihlásenia.
- **KRITICKÉ: priamy `locator.setInputFiles()` na skrytý (`hidden`) file
  input NEFUNGUJE proti reálnemu Shoptetu.** Import formulár je React
  komponent (`data-testid="inputFileUpload"`, `hidden`), ktorého vlastný
  "súbor vybraný" JS stav je naviazaný na natívny file-chooser dialóg
  spustený VIDITEĽNÝM tlačidlom "Vyberte súbor" (`<button
  onclick="...">`/label-for vzor), nie na `change` event skrytého inputu.
  Priamy `setInputFiles` DOM update prejde (input.files sa naplní), ale
  widget o tom nevie → klik na `buttonImport` (submit) sa nikdy neodošle,
  `page.waitForURL(...)` timeoutuje po 120s bez chyby predtým. Rovnaké
  zistenie ako sesterský `parovanie_produktov`'s `_do_import` komentár
  ("Shoptet widget inak súbor nezaregistruje") — fix je vždy: `const p =
  page.waitForEvent("filechooser"); await
  page.locator('button:has-text("Vyberte súbor")').first().click(); const
  fc = await p; await fc.setFiles(path);`. **Fixture (`shoptet-
  fixture.ts`) musí mať RIADENÝ tento istý tvar** (skrytý input + viditeľné
  tlačidlo s `onclick` na `.click()` skrytého inputu), inak testy proti
  fixture prejdú aj so ZLOU (priamou `setInputFiles`) implementáciou —
  presne to sa stalo tu, odhalené AŽ pri naživo overovaní na produkcii.
  **Test na KAŽDÝ ďalší podobný "štýlovaný upload" formulár:** over naživo
  proti reálnemu cieľu skôr, než len proti fixture — fixture môže byť
  príliš zhovievavá.
- **Alpine (produkčný Docker image) nemá Playwright's vlastný stiahnutý
  Chromium (glibc-only, na musl libc nikdy nenaštartuje).** Fix:
  `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` v OBOCH Docker štádiách (build aj
  runtime) + `apk add --no-cache chromium nss freetype freetype-dev
  harfbuzz ca-certificates ttf-freefont` v runtime štádiu.
  `resolveChromiumExecutablePath()` (`playwright-import.ts`) hľadá
  `/usr/bin/chromium-browser` potom `/usr/bin/chromium`, override cez
  `CHROMIUM_EXECUTABLE_PATH` env. Launch args MUSIA obsahovať `--no-
  sandbox --disable-setuid-sandbox --disable-dev-shm-usage --disable-gpu`
  (kontajner beží ako non-root `node`, žiadny GPU). Over TÝMTO vzorom pred
  spoliehaním sa naň (throwaway `node:24-alpine` kontajner, `apk add
  chromium` + `playwright`'s `chromium.launch({executablePath})` proti
  nemu — funguje, overené naživo pri návrhu #122).
- **Race medzi `select-changes` (číta, čo sa zmenilo) a `mark-synced`
  (zapisuje `synced_at`) — Playwright beh môže trvať desiatky sekúnd až
  ~2 minúty.** Keby sa TEN ISTÝ override upravil znova PO výbere, ale PRED
  označením ako synchronizovaný, naivné "označ podľa productKey"
  by tú novšiu úpravu stratilo (poslala sa len staršia hodnota, ale
  označilo by sa to ako "všetko OK"). Fix: `mark-synced` dostáva `now` =
  ČAS ZAČIATKU CELÉHO BEHU (od schedulera, PRED výberom) a UPDATE má
  navyše `updatedAt <= now` — úprava po štarte behu má nutne `updatedAt >
  now`, takže sa neoznačí a ďalší beh ju pošle znova. Rovnaký test pri
  KAŽDOM ďalšom "vyber → dlho bežiaci externý zápis → označ hotové" vzore:
  zachyť "now" PRED výberom, filtruj podľa neho pri označovaní, nie len
  podľa zoznamu id-čiek.
- **Ručné spustenie joba na produkcii BEZ pridávania manuálneho HTTP
  endpointu (ktorý ticket nechcel):** skopíruj malý `.mjs` skript, ktorý
  importuje UŽ SKOMPILOVANÉ `apps/api/dist/...` moduly, do `apps/api/`
  PRIEČINKA vnútri bežiaceho kontajnera (`docker cp` + `docker exec -w
  /app/apps/api node script.mjs`) — Node-ova ESM rezolúcia `playwright`
  balíka funguje LEN odtiaľ (`/app/apps/api/node_modules/playwright`
  existuje, `/app/node_modules/playwright` nie — len `.pnpm` store). Skript
  vytvorený mimo `/app/apps/api/` (napr. `/tmp/`) vôbec nenájde
  `playwright` balík. Po overení skript zmazať (`docker exec -u root
  ... rm`, súbory nakopírované cez `docker cp` patria rootovi, `node`
  užívateľ ich nezmaže).
- **Čítanie Shoptetovho reálneho CSV exportu na overenie (mimo appky,
  napr. pri live-acceptance kontrole) potrebuje `encoding="cp1250"`, NIE
  UTF-8** — Shoptet exportuje v Windows-1250 (obsahuje diakritiku ako
  bajty mimo ASCII), `open(..., encoding="utf-8")`/plain `grep` (bez `-a`)
  ticho zlyhá/nič nenájde na takom súbore. Použi `grep -a` na rýchlu
  kontrolu, `python3`'s `csv` modul s `encoding="cp1250"` na presné
  vytiahnutie stĺpca podľa mena (hlavička má `code`, `pairCode`,
  `internalNote` medzi ~265 stĺpcami).
- **Nová `hourly` naplánovaná úloha s injektovanou closure (rovnaký vzor
  ako `catalogImportJob`/`ordersImportJob`) = `RunX` typ + `xJob(runX:
  RunX | undefined)` v `jobs.ts`, zostavená closure v `index.ts` z
  `env.ts`'s nepovinných premenných.** `shoptetWritebackJob` beží na `:50`
  (mimo kolízie s `ordersImportJob`'s `:45`), žiadny nový advisory lock
  (žiadny manuálny trigger v tomto tickete, s ničím nepreteká).
- **Objednávkový DETAIL (issue 123, na rozdiel od #122's hromadného CSV
  importu) má ÚPLNE INÝ zápisový mechanizmus — Shoptet nemá hromadný
  import/API pre poznámku objednávky, len per-objednávkový formulár.**
  Reálna cesta (`/admin/objednavky-detail/?id=<shoptet_order_id>`, naživo
  overená na produkčnej objednávke 20261273/`shoptet_order_id=59783`): pole
  "Poznámka e-shopu" je `<textarea name="shopRemark">` (POZOR: rovnaké meno
  ako CSV export's `shopRemark` stĺpec z `.claude/rules/orders.md`, ale iný
  prístupový kanál — obsahovo je to to isté "interná poznámka predajne").
  Uloženie ide cez horný panel — `<a data-testid="buttonSaveAndStay"
  rel="saveAndStay">Uložiť</a>`, NIE skutočný `<button>` (rovnaký
  `getByRole("button", {name})` omyl by tu tichoTimeoutol presne ako pri
  #122's file-chooser gotcha) — submituje CELÝ stránkový formulár. Overenie
  zápisu VŽDY čerstvou navigáciou na tú istú URL (nikdy len DOM stav hneď po
  kliku), presne ako #122's Log-based overenie.
- **Reálny prehliadač serializuje `<textarea>` hodnotu ako CRLF pri
  odoslaní formulára (HTML forms spec), ale SKUTOČNÝ Shoptet ju server-side
  normalizuje na `\n`** (potvrdené naživo: čerstvá navigácia po uložení
  vrátila čisté `\n`, žiadne `\r`). Fixture (`shoptet-order-detail-
  fixture.ts`) MUSÍ túto normalizáciu robiť tiež — bez nej by fixture bola
  príliš zhovievavá (implementácia testovaná proti fixture s `\r\n` by
  proti reálnemu Shoptetu (ktorý normalizuje) fungovala inak), presne to
  isté zistenie ako CSV-upload widget vyššie. Test na KAŽDÝ ďalší textarea-
  zápis: over normalizáciu novej riadka naživo predtým, než fixture
  postavíš na predpoklade "echo presne to, čo appka pošle".
- **Appkina poznámka sa do cudzieho poľa NIKDY nezapisuje priamo — vždy ako
  VLASTNÝ ohraničený blok** (`note-block.ts`'s `mergeShopRemark` — značky
  `--- poznámka z appky ---` / `--- koniec ---`), aby appka nikdy
  neprepísala ručne napísaný text okolo. Čisto textová funkcia, žiadny
  DB/Playwright prístup — ľahko unit-testovateľná (idempotencia, zachovanie
  okolitého textu, mazanie LEN nášho bloku pri prázdnej poznámke) bez
  fixtúry vôbec. Rovnaký vzor pre KAŽDÉ ďalšie "appka dopisuje do cudzieho
  textového poľa, ktoré vlastní niekto iný" zadanie.
- **`markOrderNoteSynced` (issue 123) sa volá PER OBJEDNÁVKA hneď po jej
  vlastnom potvrdenom úspechu, NIE dávkovo na konci celého behu ako #122's
  `markSuppliersLinksSynced`.** Dôvod: #122 je JEDEN hromadný CSV import
  (všetko naraz alebo nič), tento zápis je slučka cez viacero nezávislých
  objednávok — zlyhanie na jednej NESMIE stratiť úspech tých pred ňou.
  Rovnaká `now`-zachytená-PRED-výberom race ochrana ako #122, len
  aplikovaná na úrovni jedného riadku namiesto zoznamu `productKeys`. Test
  na KAŽDÝ ďalší "slučka cez N nezávislých vecí, zapisovaných PLAYWRIGHTOM
  jedna po druhej": mark-as-synced patrí PER POLOŽKA, nie na koniec celej
  slučky — inak jedna zlá položka zablokuje úspech všetkých ostatných.
  **Review nájdenie (PR 143):** test tvrdiaci "zlyhanie na jednej
  neprerušuje zvyšok" musí SKUTOČNE simulovať zlyhanie (fixture metóda
  `breakOrder(id)` vracajúca stránku bez `shopRemark` poľa) — dva vždy-
  úspešné objednávky v teste NIKDY nezacvičia try/catch vetvu, aj keď kód
  za tvrdením skutočne stojí.
- **Ručné spustenie tohto NOVÉHO joba (bez pridávania HTTP endpointu)
  funguje IDENTICKÝM `docker cp` postupom ako #122** (bod nižšie, druhý
  krát overené naživo pri issue 123): `.mjs` skript importujúci
  `apps/api/dist/...` skopírovaný do `/app/apps/api/` vnútri kontajnera,
  `docker exec -w /app/apps/api node script.mjs`. `createDb()` (`db/
  client.ts`) bez argumentu sám číta `DATABASE_URL` z kontajnerovho
  prostredia — netreba ho manuálne skladať v skripte.
- **Číslo zásielky (tracking) v živej Shoptet administrácii (issue 181,
  overené naživo) NIE JE na záložke "Zásielky" objednávkového detailu** —
  tá záložka (`#t7` tab panel) ukazuje "Žiadne položky" AJ na objednávke,
  ktorá má číslo balíka reálne vyplnené (je to iný Shoptetov submodul,
  zrejme vlastná preprava/štítky, nie CSV/XML exportové pole
  `packageNumber`). Skutočné pole je skryté v dropdown menu "VIAC FUNKCIÍ"
  (položka "Číslo zásielky") priamo na hlavnej stránke objednávky, ako
  `<input name="packageNumber" id="package-number">` — nájdi ho cez
  `document.querySelector('#package-number').value`, netreba ani menu
  otvárať. Test pri KAŽDOM ďalšom "existuje X v Shoptete aj keď ho
  appka/export nevidí?" overovaní: over aj na KONTROLNEJ objednávke, o
  ktorej vieme, že pole má vyplnené — inak ľahko omylom skončíš pri
  nesprávnom/prázdnom UI prvku (presne sa to tu stalo s "Zásielky"
  záložkou) a vyvodíš falošný záver "dáta neexistujú".
- **Druhý nezávislý Shoptet export (`SHOPTET_ORDERS_XML_URL`, XML feed
  objednávok) má TIEŽ pole `<PACKAGE_NUMBER>` per `<ORDER>`, ale keď
  chýba v CSV, chýba aj tam** — nie je to nezávislý zdroj na obnovu tohto
  konkrétneho poľa (issue 181: overené na 80 objednávkach, všade prázdne
  v oboch exportoch aj v samotnej administrácii). Užitočný ako RÝCHLA
  prvá kontrola pred Playwright vzorkou (stiahni raz cez `curl` na
  `forestshop-dev` do `/tmp`, over cez `python3`, potom zmaž), ale nečakaj
  od neho zázrak pri tomto poli.
- **CSV-injection ochrana (issue 153) sedí v `csv.ts`'s `dataRowToLine`, NIE
  vo validácii vyššie prúdu.** `formula-guard.ts`'s `csvSafe` sa aplikuje na
  KAŽDÚ bunku KAŽDÉHO dátového riadku PRIAMO pri zápise CSV — chráni aj
  `code`/`pairCode` (z katalógového importu, `variants` tabuľka, BEZ
  akejkoľvek inej kontroly), nielen `internalNote` (ktorý je aj tak už
  ukotvený `^https?:\/\//`, takže formula-lead hodnota by ním nikdy
  neprešla). Akýkoľvek BUDÚCI nový stĺpec/hodnota pridaná do
  `WritebackRow`/`buildWritebackCsv` je automaticky chránená, pokiaľ ide
  cez `dataRowToLine` — nová cesta k zápisu Shoptet CSV musí VŽDY ísť cez
  `buildWritebackCsv`, nikdy cez vlastné skladanie stĺpcov mimo neho.
- **OPRAVA k nižšie ponechanému pôvodnému nálezu — "cez deň zlyháva, v noci
  funguje" NEBOLA skutočná príčina, len zhoda okolností (issue 313, vyriešené).**
  Skutočný vzor, zistený desiatkami A/B testov priamo na produkcii: `.fill()`
  na prihlasovacie polia (`admin-login.ts`) spoľahlivo NEDRŽÍ vyplnenú
  hodnotu, keď `loginToShoptetAdmin`/`chromium.launch()` beží PRIAMO v
  appka's vlastnom dlho bežiacom procese (potvrdené cez HTTP aj scheduler
  spúšťací kanál, aj hneď po čerstvom reštarte kontajnera) — ÚPLNE TEN ISTÝ
  skompilovaný kód spustený ako čerstvý SAMOSTATNÝ proces (`docker exec ...
  node ...`) funguje spoľahlivo, opakovane, striedavo s in-process
  zlyhaniami v tom istom časovom okne. Presný nízko-úrovňový mechanizmus
  (Node/V8/Chromium interakcia v takomto procese) sa NEPODARILO
  jednoznačne vystopovať napriek rozsiahlej diagnostike (elementFromPoint,
  document.activeElement, `document.querySelector(...).value` čítané ihneď
  po `.fill()`, skutočné klávesové písanie namiesto `.fill()`, 1,5s pauza
  pred kliknutím, `init: true`/`tini` namiesto appky ako PID 1 — nič z
  tohto problém nezmenilo). **Oprava: `runShoptetImport`
  (`playwright-import.ts`) aj `runOrderNoteWriteback`
  (`order-note-playwright.ts`) majú od issue 313 IZOLOVANÝ variant
  (`runShoptetImportIsolated`/`runOrderNoteWritebackIsolated`), ktorý CELÝ
  Chromium beh deleguje do krátko žijúceho DIEŤA procesu cez `child-
  runner.ts`'s `runInChildProcess` (`node:child_process`'s `fork()`) —
  appka's vlastný proces už Chromium sám nespúšťa vôbec. VŠETCI produkční
  volajúci (`run-writeback.ts`, `restock/run.ts`,
  `run-order-note-writeback.ts`) musia volať IZOLOVANÝ variant, nikdy
  priamo `runShoptetImport`/`runOrderNoteWriteback` — tie zostávajú
  exportované LEN pre testy proti fixture a pre samotné `import-worker.ts`/
  `order-note-worker.ts` (vstupné body dieťa procesu).**
  **Vzor pre KAŽDÚ ĎALŠIU Playwright automatizáciu pridanú do tohto
  modulu:** nová funkcia, čo sama volá `chromium.launch()`, potrebuje
  VLASTNÝ dieťa-proces worker (rovnaký vzor ako `import-worker.ts`/
  `order-note-worker.ts`) a volania cez `runInChildProcess` — NIKDY priamy
  in-process `chromium.launch()` z produkčného volajúceho kódu, aj keby
  lokálne/v teste fungoval spoľahlivo (presne to je klamlivé — fungoval aj
  tu, kým appka nebežala dosť dlho/za reálnych podmienok).
  **Worker skript (`.js` v `dist/`) sa v testoch/lokálnom vývoji (vitest,
  žiadny `tsc -b` build) NENÁJDE** — `child-runner.ts`'s `resolveWorker`
  preto s existenciou skompilovaného `.js` súboru počíta ako s VOLITEĽNOU:
  keď chýba, spustí SESTERSKÝ `.ts` súbor cez `node_modules/.bin/tsx`
  namiesto plain node (rovnaký `TSX_BIN` vzor ako
  `e2e-setup-user-isolation.integration.test.ts`) — tsx je len devDependency,
  nikdy v produkčnom obraze, preto je to VÝHRADNE záložka pre chýbajúci
  build, nikdy predvolená cesta.
  **`Buffer` cez `fork()`'s `serialization: "advanced"` (V8 structured
  clone) NEPRICHÁDZA na druhej strane ako skutočná `Buffer` inštancia —
  príde ako obyčajný `Object`, čo `writeFile(cesta, csv)` odmietne
  ("data argument must be ... Buffer").** Test na KAŽDÝ ďalší dieťa-proces
  vstup nesúci binárny obsah: pošli ho ako base64 REŤAZEC
  (`ImportWorkerInput`'s `csvBase64`), dekóduj `Buffer.from(str, "base64")`
  AŽ VNÚTRI workera — nikdy sa nespoliehaj na to, že "advanced" serializácia
  Buffer prenesie bezo zmeny typu.
  **Vedľajší nález, nesúvisiaci s hlavnou príčinou, ale opravený v tom istom
  PR:** appka bola PID 1 vo vlastnom kontajneri bez skutočného init procesu
  — `docker-compose.prod.yml`'s `app` service dostala `init: true`
  (zabudovaný Docker `tini`), čo naživo overene rieši nazbierané zombie
  Chromium/crashpad procesy (osirelé po KAŽDOM `browser.close()`, keďže nič
  ich predtým nereapovalo) — appka je odvtedy PID 2+, appka's vlastný
  SIGTERM handler (issue 78) sa nemení.
- **Ako naživo overiť izolovaný child-process login/import beh (issue 313's
  post-deploy overenie) BEZ dotknutia sa reálnych dát:** volaj priamo
  `runShoptetImportIsolated` (compiled `dist/modules/shoptet-writeback/
  playwright-import.js`), NIE `runRestock`/`runShoptetWriteback` (tie
  wrappery jediné zapisujú do DB — `recordEvents`/`markSuppliersLinksSynced`
  — priame volanie `runShoptetImportIsolated` teda nezanechá ŽIADNU stopu v
  `job_run` ani inej tabuľke). Postav CSV cez skutočný `buildRestockCsv`
  (compiled `dist/modules/shoptet-writeback/csv.js`) s JEDNÝM riadkom, ktorý
  má ZJAVNE vymyslený, neexistujúci `code` (napr. `TESTOVACI-KOD-
  NEEXISTUJE-<timestamp>-<n>`) — Shoptet ho nevie napárovať na žiadny reálny
  produkt (nahlási `failed: 1`, čo je OČAKÁVANÝ, neškodný výsledok), ale
  celý ostatný beh (prihlásenie, baseline, upload, bezpečné nastavenia,
  submit, čítanie Logu) prebehne PRESNE rovnako ako pri skutočnom behu —
  vrátane cvičenia `child-runner.ts`'s `resolveWorker` v produkčnom obraze
  (over VOPRED, že `tsx` nikde v obraze neexistuje, teda vetva "chýbajúci
  build" nemohla byť tichou náhradou). Spusti to N-krát za sebou (loop v
  `.mjs` skripte, `docker cp` do `/app/apps/api/` presne ako pri manuálnom
  spustení joba, pozri bod nižšie) — jediný beh nič nedokáže o
  INTERMITENTNEJ chybe, N opakovaní (10 stačilo pri #313) áno. Po behu
  zmaž skript (`docker exec -u root ... rm`) a over `docker exec ... ps aux`
  na nulu osirelých Chromium procesov. `buildRestockCsv`/`buildWritebackCsv`
  ODMIETNU prázdne (0-riadkové) pole — jeden vymyslený riadok namiesto
  úplne prázdneho súboru obchádza tento guard bez toho, aby sa oň muselo
  zasahovať, a je aj bližšie realistickej ceste, akou by appka skutočný
  import poslala.
- **`runShoptetImportIsolated` VYHADZUJE (rejectne promise) na TVRDOM
  zlyhaní — nenájde prihlasovací formulár, nenájde bezpečný radio
  (`ensureSafeSettings`), dieťa proces skončí bez výsledku (`child-
  runner.ts`) — nie len vracia `{ok:false}` (to je LEN pre mäkké zlyhania,
  keď sa CSV reálne odoslalo, ale Log ukázal chybu/nejednoznačný text).**
  Kým `run-writeback.ts` bolo JEDINÝM krokom celého behu (issue 122), táto
  výnimka jednoducho zastavila celý job — `shoptetWritebackJob`
  (`scheduler/jobs.ts`) ju odchytí a zapíše ako `job_run.status =
  "failure"`, presne podľa zámeru. **Akonáhle vznikne DRUHÝ nezávislý
  krok volajúci TÚ ISTÚ funkciu v sekvencii (issue 387 E7's `run-writeback-
  sequence.ts`: linkový → stavový), táto výnimka by BEZ VLASTNÉHO
  `try`/`catch` v KAŽDOM podbehu prešla priamo cez orchestrátor a
  zastavila by aj pokus o ĎALŠÍ krok** — presný opak "nezávislosti", ktorú
  taký orchestrátor sľubuje (review nález, opravené commitom `e6c2695`:
  `run-writeback.ts`/`run-state-writeback.ts` teraz OBIDVA obaľujú svoje
  `runShoptetImportIsolated` volanie a premieňajú výnimku na normálny
  `{status:"failed", processed:null, failed:null, errorDetail:...}`
  výsledok). **Pri KAŽDOM ďalšom orchestrátore, čo reťazí VIAC volaní
  tejto (alebo `runOrderNoteWritebackIsolated`) funkcie za sebou:** over,
  že KAŽDÉ volanie má VLASTNÝ `try`/`catch`, nikdy sa nespoliehaj na to, že
  doterajší jediný-krokový vzor (bez `try`/`catch`) je bezpečný aj vo
  viackrokovom kontexte.
- **Testovanie "prvé z N sekvenčných volaní tvrdo zlyhá, druhé uspeje" BEZ
  mockovania internej logiky (repo zakazuje mock reálneho kódu, len
  externých sieťových hraníc):** `shoptet-fixture.ts`'s
  `failNextImportFormOnce()` (issue 387 E7) — jednorazovo vynechá bezpečný
  radio na ĎALŠOM `GET /admin/import-produktov/` (spotrebuje sa, ďalší
  request je normálny). Na rozdiel od konštruktorového `omitSafeRadio`
  (platí na KAŽDÝ request rovnako, takže dve sekvenčné volania by boli
  nerozlíšiteľné — obe by zlyhali identicky), tento toggle robí presne
  JEDNO volanie tvrdo zlyhať a nasledujúce prejsť normálne — jediný
  spôsob, ako naživo (nie mockom) dokázať, že DRUHÉ volanie orchestrátora
  sa SKUTOČNE spustilo, nielen že prvé zlyhalo.
- **PÔVODNÝ (mylný) nález, ponechaný pre históriu — pozri opravu vyššie:**
  Ručný ("Spustiť teraz") beh Playwright login flow-u DO Shoptet
  administrácie cez DEŇ vie zlyhať s "prihlasovací formulár stále
  viditeľný" — nočný naplánovaný beh (okolo 4:50) funguje spoľahlivo
  (issue 313, zistené pri post-deploy overovaní issue 307). `job_run`
  história ukázala jasný vzor: noc = úspech, ručný denný pokus = zlyhanie
  (aj DVAKRÁT po sebe). Skutočná príčina a oprava sú v bode vyššie — vzor
  "noc funguje, deň nefunguje" bol len zhoda okolností (kontajner bol
  reštartovaný v ten deň krátko pred zlyhaniami), nie skutočná časová
  závislosť.
- **`shoptet-writeback-sequence.integration.test.ts`'s "state writeback
  enabled" test má DVA nahlásené (issue 405), NEDETERMINISTICKY sa
  striedajúce zlyhania — OBIDVA sú odtlačok zdieľanej-Postgres TRUNCATE
  kolízie (`.claude/rules/local-dev.md`), NIE appkin bug.** Tento test beží
  dlho (LINK import ~13-15s, celá sekvencia LINK+STATE ~30s+) a `state:`
  výsledok sa číta cez `isStateWritebackEnabled` (fail-closed `row?.enabled
  ?? false`) AŽ PO dokončení LINK importu — dostatočne dlhé okno na to, aby
  súbežný `scripts/e2e-setup.ts`'s NEZAMKNUTÝ TRUNCATE (iný worktree na tom
  istom zdieľanom `forestshop_app-postgres-1`, port 5433) stihol vyprázdniť
  tabuľku SPOD tohto testu. **Deterministicky reprodukované na vlastnej
  izolovanej throwaway Postgres inštancii** (nulové riziko pre zdieľaný box):
  `TRUNCATE TABLE pairing_state_writeback_settings;` vykonaný ~6s do behu dá
  presne `expected {..., state:{status:'ok',...}} to deeply equal {...,
  state:{status:'disabled'}}` (prvý nahlásený tvar zlyhania);
  `TRUNCATE TABLE product_supplier_link_override;` vykonaný ~20s do behu dá
  presne `expected undefined to be '2026-02-01T00:00:00.000Z'` (druhý
  nahlásený tvar zlyhania, `link?.syncedAt` na chýbajúcom riadku). 4/4 čisté
  izolované behy (žiadna súbežná aktivita na DB) prešli bez jediného flaku —
  appkin/testovací kód je korektný, keď nič iné DB nekolíduje. **Pri
  ĎALŠOM výskyte JEDNÉHO z týchto dvoch presných tvarov zlyhania na tomto
  teste:** podozrievaj NAJPRV zdieľanú-DB kolíziu (over súbežné worktree
  procesy/`docker ps`, spusti izolovaný re-beh na throwaway Postgres inštancii,
  presne ako `.claude/rules/local-dev.md`'s vlastný postup pre iné testy) —
  nehľadaj appkin bug, kým izolovaný beh sám neflaká.
- **Split (per-veľkosť) linky sa zapisujú ZLÚČENÉ do EXISTUJÚCEHO linkového
  importu, NIE tretím samostatným importom (issue 423).** Split produkt
  (`pairing_decision.status='split'`) má linky per veľkosť vo
  `pairing_variant_link` (kľúč `variant.code`), NIE v
  `product_supplier_link_override`. Keďže linkový CSV je aj tak per-variant
  `code;pairCode;internalNote`, split riadky majú IDENTICKÝ tvar a stačí ich
  primiešať: `select-variant-links.ts`'s `selectChangedVariantLinks` (gate
  `status='split'` + časový diff cez nový `pairing_variant_link.synced_at`)
  dodá per-veľkosť riadky, `run-writeback.ts` ich ZLÚČI s produktovými do
  JEDNÉHO `runShoptetImportIsolated` behu (žiadny druhý browser child-proces,
  žiadny nový Štart/Stop prepínač — internalNote je privátna poznámka).
  **Kľúčová invariant: kódy oboch ciest musia byť DISJUNKTNÉ**, inak Shoptet
  zruší CELÝ import na duplicitnom kóde — preto `selectChangedSupplierLinks`
  (produktová cesta) VYLÚČI split-riadené varianty (LEFT JOIN
  `pairing_variant_link` + `pairing_decision`, `WHERE NOT (link existuje A
  status='split')`); `dedupeWritebackRowsByCode` (per-veľkosť riadky prvé) je
  len obranná vrstva. Po úspechu sa označia OBE strany synced
  (`markSuppliersLinksSynced` + `markVariantLinksSynced`, oba `updated_at <=
  now` race guard). Rovnaký "časový diff + gate + mark-after-confirm" vzor
  ako stavový writeback (E7), len nad `pairing_variant_link`.
- **`selectChangedSupplierLinks`'s marking set je od issue 423 GROUP BY count
  (zmenené overridy s ≥1 variantom), nie productKeys emitovaných riadkov.**
  Dôvod: fully-split produkt (override zmenený, VŠETKY varianty split-riadené)
  vyprodukuje 0 riadkov, ale jeho override je dormantný (pokrytý per-veľkosť
  linkami) — musí sa označiť synced, inak re-selectuje donekonečna. Skutočná
  "override na productKey s 0 variantmi" anomália (PR 140) sa STÁLE NEoznačí a
  zaloguje — jedna GROUP BY otázka rozlíši oboje podľa `count(variants.code) >
  0`. Test pokrýva oba (`P10` fully-split → marked, `P7` no-variant → warned).
- **Nová appka NEMÔŽE spoľahnúť sa na round-trip cez Shoptet pre per-veľkosť
  dáta (issue 423) — na rozdiel od starej appky.** `products.internalNote` je
  PRODUKTOVÁ úroveň (jedna hodnota na produkt, katalógový import ju kolapsuje),
  `variants` nemá vlastný `internal_note` stĺpec — takže per-veľkosť link
  zapísaný do Shoptetu sa round-tripom NEVRÁTI ako per-variant. Preto downstream
  flow (supplier-stock, `.claude/rules/supplier-stock.md`) čítajú
  `pairing_variant_link` PRIAMO, nie cez `products.internalNote`. Prieskum
  starej appky (`parovanie_produktov` @ f76cafa): mala `internalNote` per
  variant v exporte, takže round-trip tam fungoval — v tejto appke NIE.
- **KAŽDÁ CSV-emitujúca write-back SELECT cesta MUSÍ filtrovať
  `isNull(variants.missingSince)` (issue 465).** Katalógový import variant, ktorý
  zmizol zo Shoptetu, NEMAŽE — len nastaví `variant.missing_since`. Bez tohto
  filtra sa mŕtvy `code` aj tak pošle do CSV, reálny Shoptet import odmietne CELÚ
  all-or-nothing dávku (`Zlyhanie variantov: 1` → `failed:1`), `run-writeback.ts`
  pri `!outcome.ok` neoznačí NIČ ako synced → identická otrávená dávka sa vyberá
  KAŽDÚ HODINU donekonečna (naživo: 173 zlyhaní za sebou od 13. 8.), pričom jeden
  mŕtvy kód blokuje aj zdravé súrodenecké overridy v tej istej dávke. Diera bola
  vo VŠETKÝCH troch cestách: produktová (`select-changes.ts`), split
  (`select-variant-links.ts`) aj STAVOVÁ (`select-states.ts`, feature 387 E7).
  Pri KAŽDEJ ďalšej novej write-back SELECT ceste (nový CSV zdroj) pridaj ten
  filter hneď — je to systémová vlastnosť „Shoptet neprijme zápis pre kód, ktorý
  už nemá", nie jednorazová oprava.
- **Marking-set pri missing_since (issue 465, rozšírenie #423 GROUP BY logiky):**
  produkt so VŠETKÝMI variantmi `missing_since` emituje 0 riadkov, ALE má
  varianty → v produktovej ceste sa OZNAČÍ synced (nech necyklí donekonečna,
  presne vzor fully-split dormant override z #423) PLUS `log.warn`
  (`markedProductKeys`) — nikdy tichý drop, lebo do Shoptetu sa preň reálne nič
  nezapísalo. Rozlíšenie „všetky missing" (warn+mark) od fully-split-dormant
  (tichý mark) od „0 variantov vôbec" (skip+warn) robí druhá otázka
  `liveVariantOverrides` (innerJoin + isNull(missingSince), selectDistinct).
  Split a stavová cesta majú jednoduchšiu štruktúru — tam all-missing produkt
  padne do ich existujúcej „bez variantu" vetvy (re-select 0 riadkov / skip +
  warn, neotrávi nič), self-heal pri návrate variantu.
- **Test poison dávky proti fixture:** globálny `setOutcome("partial")` NEvie
  vyjadriť „dávka padne KVÔLI konkrétnemu mŕtvemu kódu". `shoptet-fixture.ts` má
  `failImportWhenCsvContainsCode(code)` (issue 465) — import vráti `failed:1` LEN
  keď nahrané CSV obsahuje daný `code`; keď ho oprava odfiltruje, prejde. Tak sa
  end-to-end testom preukáže, že otrávený produkt neblokuje sync zdravého
  súrodenca. Helper `insertTestVariantForProduct` má `missingSince?: Date|null`.
- **`loginToShoptetAdmin` (`admin-login.ts`) po `page.goto` kontroluje blokovú
  stránku Shoptetu (403 + „Access temporarily blocked“) a vyhodí
  `ShoptetBlockedError` (`shoptet_blocked: …`) HNEĎ (issue 598).** Predtým čakal
  30 s na `getByPlaceholder("E-mail")` a restock 23.–25. 10. 2026 padal na
  nezrozumiteľnom „locator.fill: Timeout". Predpona správy prežije IPC z dieťa
  procesu. Fixtúra: `startShoptetFixture({ blocked: true })`. Plné pravidlá:
  `.claude/rules/shoptet-http.md`.
- **Appka nikdy nezapíše text dostupnosti „Skladom" ani „Momentálne
  vypredané"; jediný zapisovaný text je „Predaj skončil" (rozhodnutie majiteľa
  7. 12. 2026).** Obchod má predvolené texty dostupnosti v globálnom nastavení
  (Shoptet ich ukáže pri PRÁZDNOM poli podľa zásoby) a výslovný text v poli
  riadka nastavenie PREPISUJE. Preto: predáva sa = zásoba 999999 a OBE polia
  (`availabilityInStock`, `availabilityOutOfStock`) prázdne; vypredané =
  zásoba 0 a OBE polia prázdne (text prepne Shoptet sám); predaj skončil =
  zásoba 0, `availabilityOutOfStock` „Predaj skončil", `availabilityInStock`
  prázdne (s AKÝMKOĽVEK textom). Hlavný import nesie iba zásobu (a pri ukončení
  „Predaj skončil"), polia sa vyprázdňujú samostatným importom (nižšie). Starý
  výslovný text PRESNE „Skladom" / „Momentálne vypredané" (v ktoromkoľvek poli)
  sa vyprázdni pri zápise TOHO riadka appkou (restock, stavový zápis), nie
  hromadne; iný ručný text (napr. „Do 3 dní") ostáva, appka ho nemení a ohlási
  (log + `customAvailabilityTextCodes` vo výsledku behu restocku aj stavového
  zápisu v `job_run.detail`, karta na Upozorneniach sa nezakladá). Rozhodnutie
  per riadok: `availabilityTextCleanup(state, uložené texty)`. Zásoby, tvar
  riadkov (`availabilityWrite("selling" | "sold_out" | "sale_ended")`) aj
  názvy má JEDINÝ zdroj `shop-availability/states.ts`. **Poistka:** Shoptet
  pri CSV importe s NEZNÁMYM názvom dostupnosti založí NOVÚ dostupnosť (napr.
  starý text „Vypredané" alebo „Predaj výrobku skončil" by vyrobil štvrtú a
  piatu) — `buildStatesCsv` (jediný builder, ktorý text zapisuje) volá cez
  `availabilityCells` `assertWritableAvailabilityText` pre KAŽDÝ zapisovaný
  (neprázdny) text; neplatný názov aj „Skladom" / „Momentálne vypredané"
  VYHODÍ ešte pri skladaní súboru, nič sa nenahrá (fail-closed). Prázdne pole
  vyprázdňuje IBA `buildClearAvailabilityCsv` (nižšie). Round-trip test
  (`states.test.ts`): každý zapísaný stav `deriveVariantState` pri ďalšom
  importe prečíta ako ten istý stav.
- **Stavový zápis z Párovania (od 3. 12. 2026) posiela LEN stĺpce, ktoré pre
  daný produkt mení, a žiadne prázdne bunky.** Prázdnu bunku Shoptet pri
  importe s `applyEmptyValues` 0 (všetky bežné importy appky) ignoruje a
  hodnota ostane; s `applyEmptyValues` 1 ju vymaže (`seoTitle`, overené
  28. 11. 2026) — „nemeniť" tak nesmie závisieť od voľby vo formulári.
  „📦 Nie je skladom" → pre každú NEukončenú VEĽKOSŤ IBA
  `code;pairCode;stock` = `0` (bez textov, rozhodnutie majiteľa 7. 12. 2026),
  BEZ `productVisibility` (predtým `visible` zobrazilo aj produkt, ktorý
  majiteľ skryl). Ukončená veľkosť
  (`isSaleEndedVariant`: `variant_visibility` "0" alebo KTORÝKOĽVEK uložený
  text dostupnosti obsahuje „skon") sa nedotkne (prepísal by sa jej text
  „Predaj skončil"). Rozhoduje VEĽKOSŤ, nie `state`: vypredaná veľkosť
  skrytého/blokovaného produktu je `discontinued` len kvôli viditeľnosti
  produktu a zásobu 0 dostane. Produkt so všetkými živými veľkosťami
  ukončenými nemá čo zapísať a označí sa hneď (`noopProductKeys`).
  „🚫 Už sa nebude predávať" (rozhodnutie majiteľa 5. 12. 2026) → všetky živé
  varianty `stock=0` a `availabilityOutOfStock` „Predaj skončil", BEZ stĺpca
  `availabilityInStock` (to pole má byť PRÁZDNE a vyprázdni ho vyprázdňovacia
  fáza, nižšie), `variantVisibility` 0 okrem PRESNE JEDNEJ s 1 — všetky skryté =
  stránka vráti HTTP 404. Ktorá ostane viditeľná (`pickVisibleSaleEndedVariant`):
  tá viditeľná DNES (`variant.variant_visibility` z posledného exportu nie je
  "0", prázdne = viditeľná); keď je dnes viditeľných viac, prvá z nich v
  poradí riadkov exportu (`variant.export_row`), keď žiadna, prvá zo všetkých
  (bez poradia, t. j. import pred stĺpcom, idú na koniec, medzi sebou podľa
  kódu). Stredná veľkosť z rozsahu sa už nepoužíva. Oba stĺpce ukladá
  katalógový import (migrácia 0071);
  `productVisibility=detailOnly` LEN keď je produkt dnes `visible`/`detailOnly`
  (skrytý/blokovaný ostáva, stĺpec sa preň neposiela). Produkt bez variantov
  (prázdny `pairCode`) `variantVisibility` nedostane. **Poistka pred prvým
  importom so stĺpcami `variant_visibility`/`export_row`:** ukončený produkt,
  ktorý má živý variant s `export_row` NULL (ešte nebol importovaný s novým
  stĺpcom), sa preskočí, NEoznačí a zaloguje (`awaitingImportProductKeys`) —
  ďalší beh po katalógovom importe ho zapíše. **Jedna hlavička na
  súbor** → `groupStateRowsByColumns` rozdelí riadky podľa sady stĺpcov na
  SAMOSTATNÉ importy (najviac 5 v prvej fáze: vypredané; ukončené s/bez
  `productVisibility` × s/bez `variantVisibility`; v druhej fáze najviac 2:
  skryté veľkosti s/bez `productVisibility`). Zvolené pred „hodnotou rovnou súčasnej", lebo
  tá by do Shoptetu zapisovala hodinu starú viditeľnosť z DB a mohla prepísať
  medzičasom zmenenú. Všetky riadky jedného produktu sú v jednej skupine →
  `stateSyncedAt` sa označí po skupinách hneď po jej potvrdenom úspechu.
  Mäkké zlyhanie skupiny (`{ok:false}`) ju neoznačí a pokračuje sa ďalšou
  (otrávená skupina neblokuje ostatné, issue 465); tvrdé (výnimka — login,
  blok Shoptetu) beh zastaví. **Fázy:** najprv riadky, ktoré ostávajú
  viditeľné (vypredané; pri „Už sa nebude predávať" `variantVisibility` 1 +
  text, zásoba, prípadne `productVisibility`), AŽ po ich potvrdenom úspechu
  riadky so `variantVisibility` 0 — produkt nikdy neostane bez viditeľnej
  veľkosti (HTTP 404) — a nakoniec vyprázdňovacie fázy: `availabilityInStock`
  (ukončené riadky s neprázdnym textom, vypredané riadky s presne „Skladom" /
  „Momentálne vypredané"), potom `availabilityOutOfStock` (vypredané riadky s
  presne týmito textami); fáza bez riadkov sa vynechá. Produkt so zlyhanou
  fázou sa do ďalšej nepošle; `stateSyncedAt` dostane až po úspechu VŠETKÝCH
  svojich fáz (opakovaný beh je idempotentný).
- **Vyprázdnenie poľa dostupnosti ide IBA samostatným importom
  `code;<jedno pole dostupnosti>` s voľbou „aplikovať prázdne hodnoty"
  (`applyEmptyValues`, rozhodnutie majiteľa 5. a 7. 12. 2026).** Shoptet prázdnu
  bunku pri importe s `applyEmptyValues` 0 ignoruje; s `applyEmptyValues` 1 vymaže KAŽDÉ pole,
  ktorého bunka je v súbore prázdna (overené naživo 5. 12. 2026 na skúšobnom
  produkte: s CSV iba `code;availabilityInStock` sa zmenil iba tento stĺpec).
  Preto: `buildClearAvailabilityCsv(column, rows)` pustí IBA hlavičku
  `code;availabilityInStock` alebo `code;availabilityOutOfStock` (podľa
  parametra) a IBA prázdne hodnoty (iný stĺpec, druhý stĺpec dostupnosti aj
  neprázdna hodnota vyhodí); dve polia = dva samostatné importy. Posiela sa
  LEN pre riadky, ktoré appka práve zapisuje, podľa uložených textov z
  posledného importu (`availabilityTextCleanup`); pole bez riadkov sa
  vynechá. Volajú ho stavový zápis (vyprázdňovacie fázy, vyššie) a restock
  (po potvrdenom hlavnom importe, `restock/run.ts`; zlyhanie vyprázdnenia
  zapnutie NEZRUŠÍ — vráti sa ako `warnings` vo výsledku behu). Kým
  vyprázdnenie neprejde, zákazník vidí ten istý text (starý výslovný text je
  rovnaký ako predvolený; pri ukončení zásoba 0 → „Predaj skončil").
  `runShoptetImport` má `applyEmptyValues` (predvolene `false`):
  `ensureSafeSettings` voľbu vo formulári nastaví presne podľa neho a PRED
  odoslaním ju overí read-back (fail-closed). Pri `true` bez voľby vo
  formulári import nespustí; pri `false` bez voľby pokračuje (predvolená
  hodnota Shoptetu je vypnutá) a zaloguje to. Zaškrtávacie pole hľadá podľa
  mena poľa `applyEmptyValues` alebo popisku „… prázdnych hodnôt"; iné pole
  s menom `applyEmptyValues` (skrytý input, select, zvolený prepínač) nastaviť
  nevie, ale jeho odosielanú hodnotu prečíta — pri `false` musí byť
  vypnutá (`""`/`0`/`false`/`off`/`no`), inak import nespustí. Naživo cez
  Playwright NEOVERENÉ. Fixtúra (`startShoptetFixture`, voľba
  `applyEmptyValuesField`: zaškrtávacie pole, žiadne, skrytý input 1/0) a
  `imports()` vracia CSV aj stav voľby pri každom odoslanom importe. `missing_since` filter (issue 465), dedup podľa
  `code` aj `expectedRows` Log-overenie (po skupinách) ostávajú.
- **`internalNote` sa pri zápise odkazu nikdy neprepisuje celý** —
  `setSupplierLinkInNote` (`catalog/supplier-link.ts`) nahradí v poslednej
  známej poznámke produktu LEN prvý odkaz (bez neho vloží odkaz na začiatok);
  produktová aj split (per-veľkosť) cesta volajú tú istú funkciu nad
  poznámkou PRODUKTU. Podrobne `.claude/rules/catalog.md`.
- **Dva sklady: stavový zápis NIKDY nepíše `stock`, keď posledný prijatý export
  má stĺpce `stock:<sklad>`** (testovací Shoptet 14. 12. 2026: starý `stock` pri
  importe ide do PREDVOLENÉHO skladu = predajne). `resolveStateStockColumn`
  (`supplier-warehouse.ts`) rozhoduje z `catalog_snapshot.stock_warehouses`
  posledného prijatého (poradie `fetched_at` ako brána katalógu) a z POSLEDNEJ
  KONTROLY exportu (`coalesce(last_confirmed_at, fetched_at)`, aj duplikát):
  zápis ide, len keď posledná kontrola je prijatý export s tvarom posledného
  prijatého. Odmietnutý export (aj nečitateľný bez hlavičky) alebo duplikát
  staršieho exportu s iným tvarom → zastaviť, aj pri jednom sklade (môže to
  byť e-shop s novým skladom). Posledná kontrola staršia než 3 hodiny
  (`STOCK_SHAPE_MAX_AGE_MS`, sťahovanie zlyháva) → zastaviť. Výber názvu v nastavení ponúka aj sklady
  novších odmietnutých exportov (premenovaný sklad), a
  z nastavenia `supplier_warehouse_settings.name` (Párovanie → Sklad
  dodávateľov, `GET/PUT /api/pairing-review/supplier-warehouse`): jeden sklad →
  `stock`; viac skladov + nastavený sklad, ktorý export má → `stock:<sklad>`;
  inak (aj bez prijatého exportu) NIČ nenahrá a založí kartu `sklad_dodavatelov`
  (pri každom behu); ak čaká aspoň jedno rozhodnutie, beh vráti `stopped` a
  `shoptetWritebackJob` vyhodí (`job_run` = failure) — bez čakajúcich
  rozhodnutí je to `nothing_changed`, aby Plánovač nehlásil chybu každú hodinu.
  Restock (`restock/run.ts`, „predáva sa“ = 1000 pri `stock:<sklad>`, 999999 pri `stock`, `availabilityWrite("selling", stĺpec)`) berie stĺpec z toho istého
  `resolveStateStockColumn` (`buildRestockCsv(rows, stockColumn)`); pri `ok: false`
  nenahrá nič a vráti `stopped` s dôvodom, `runObservedRestock` (`scheduler/jobs.ts`)
  beh vyhodí (`job_run` = failure). Kartu `sklad_dodavatelov` zakladá iba stavový
  zápis. Linkový import skladový stĺpec nemá — `csv.ts` to overí pri
  načítaní modulu (`assertNoStockColumn`). Nový zápis do Shoptetu so zásobou
  musí ísť cez `resolveStateStockColumn`, nikdy s pevným `stock`.
- **Dva sklady, model 16. 12. 2026:** predajňa (predvolený sklad) = skutočné kusy,
  appka do nej nikdy nepíše; sklad dodávateľov = vypínač 1000/0. Po každom
  úspešnom importe so zásobou `recordWrittenStock` (`supplier-warehouse.ts`)
  uloží `stock_by_warehouse[sklad]` a `variant.stock` = súčet (pri jednom sklade
  `stock`); zápis 0 nastaví `app_off_written_at` (import ho nevezme ako ručné
  vypnutie). Stavový zápis posiela aj ručné značky veľkostí (`manual_off_at`
  novšie než `manual_off_synced_at`, riadok `sizeMark`, neoznačuje rozhodnutie)
  a „Predaj skončil“ pri kusoch v predajni zapíše iba 0 u dodávateľov, rozhodnutie
  nechá čakať a založí kartu `predaj_skoncil_kusy`; po doprodaní ho dokončí a
  kartu zatvorí (`sale-ended-shop-stock.ts`, `completedAfterSellOut`). Hodnota
  ≥ 100000 v predajni (staré 999999) = kusy neznáme, Predaj skončil čaká.
  Vyprázdnenie starého textu (`legacyTextCleanup` v `select-states.ts`) platí
  pre KAŽDÝ zapisovaný riadok vrátane značiek veľkostí a čakajúceho Predaj
  skončil; tie riadky rozhodnutie neoznačujú ani vo vyprázdňovacích fázach.
  Celý beh drží spoločný zámok zápisu zásoby s restockom (`withStockWriteLock`,
  `STOCK_WRITE_LOCK_KEY`).
