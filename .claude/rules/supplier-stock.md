---
paths:
  - "apps/api/src/modules/supplier-stock/**"
  - "apps/api/src/modules/restock/**"
  - "apps/api/src/http/supplier-stock-routes.ts"
  - "apps/api/src/http/restock-routes.ts"
  - "apps/web/src/supplierStockApi.ts"
  - "apps/web/src/restockApi.ts"
  - "apps/web/src/components/SupplierStockSection*.tsx"
  - "apps/web/src/components/RestockSection*.tsx"
  - "apps/api/tests/supplier-stock-*.test.ts"
  - "apps/api/tests/restock-*.test.ts"
---

# Dodávateľský sklad a prepínanie Vypredané → Skladom (issues 212, 213)

- **`detailOnly` má ROVNAKÝ `variant.state` ako bežné vypredané — vylúčiť sa
  dá JEDINE cez `variant.product_visibility`.** `HIDDEN_VISIBILITIES`
  (`catalog/availability.ts`) `detailOnly` zámerne NEobsahuje (taký produkt sa
  dá kúpiť cez priamy odkaz, nie je to „ukončený predaj"). Zmerané na
  produkcii pri nasadení #213: 25 variantov `detailOnly` spĺňalo VŠETKY
  ostatné podmienky prepnutia a vylúčila ich jedine kontrola
  `product_visibility = 'visible'` — bez nej by sa zapli. Každá ďalšia
  automatizácia, ktorá niečo ZAPÍNA, potrebuje tú istú podmienku; `state`
  sám nestačí.
- **Predobjednávka je od issue 526 tiež vstupom do prepnutia, ale kotví sa na
  `state='sellable'` + TEXTE, nie na novom stave.** Shoptet text „Predobjednávka"
  nemá v `deriveVariantState` vlastnú vetvu (od 3. 12. 2026 rozhoduje zásoba —
  so zásobou > 0 je `sellable`, pri nule ho vezme vypredaná vetva), takže
  katalóg / feed-cross-check / pairing / vyhľadávanie ho vidia presne ako
  doteraz — vedome sa NEZAVIEDLA nová `variant_state` enum hodnota (bola by to
  migrácia + owner-viditeľná prekvalifikácia naprieč všetkými konzumentmi
  `state`, ktorú Štěpán nepýtal). `allRestockCandidates` (`restock/queries.ts`)
  preto berie `state='out_of_stock' OR (state='sellable' AND
  lower(availability_text) LIKE '%predobjedn%')`. Marker („predobjedn") žije
  JEDINE v `availability.ts` (`PREORDER_MARKERS`, vedľa `OUT_OF_STOCK_MARKERS`),
  odkiaľ ho `restock/queries.ts` importuje — SQL sa nikdy nerozíde s
  interpretáciou textu. Kotva `state='sellable'` dáva ochrany zadarmo:
  jednotlivo vypnutá predobjednávková veľkosť je už `discontinued` (`availability.ts`
  kontroluje vypnutie PRED textom) a `detailOnly` predobjednávku vylúči existujúci
  `product_visibility='visible'` filter — netreba nič duplikovať. **Idempotencia
  predobjednávky:** predtým restock prepísal text na „Skladom" → LIKE prestal
  sedieť. Od rozhodnutia majiteľa 7. 12. 2026 je „predáva sa" zásoba 999999 a
  PRÁZDNE polia, preto restock pri kandidátovi s `reason` "preorder" po
  potvrdenom zápise zásoby VYPRÁZDNI každé pole s predobjednávkovým textom
  (`PREORDER_MARKERS`, `availabilityInStock` aj `availabilityOutOfStock`) tým
  istým vyprázdňovacím importom ako starý Skladom / Momentálne vypredané
  (`restockTextCleanup` v `restock/run.ts`). Predobjednávka teda nie je „iný
  ručný text" (ten ostáva a len sa ohlási). Ďalší katalógový import prečíta
  prázdne pole → predvolený text → LIKE nesedí → kandidátom prestane byť. Keď
  vyprázdnenie zlyhá, je to varovanie vo výsledku behu a variant ostáva
  kandidátom, takže ďalší beh vyprázdnenie zopakuje (idempotentné). **Feed-guard (issue 226) sa
  na predobjednávku NEAPLIKUJE** (na rozdiel od vypredanej vetvy, kde feed
  „in stock" je rozpor s naším `out_of_stock`): predobjednávka je `sellable`,
  takže feed „in stock" je ZHODA (`compareStateToFeed`), nie rozpor — vylúčiť na
  ňom kandidáta by ticho zahodilo predobjednávky, ktoré Shoptet vo feede hlási
  ako „in stock" (naživo 31. 8. 2026 overené na produkte 15741: jeho
  predobjednávkové varianty majú vo `google.xml` PRÁZDNU `<g:availability>`,
  takže konkrétne tie prejdú aj so starým guardom — ale sémanticky je guard pre
  predobjednávku zlý, preto je v `allRestockCandidates` zabalený IBA do
  `out_of_stock` vetvy: `or(and(out_of_stock, feedNotInStock), and(sellable,
  predobjednávka-text))`). `PREORDER_MARKERS` je NEPRÁZDNY tuple + `?? sql\`false\``
  v query = fail-closed (prázdny zoznam nikdy nesmie zapnúť všetko predajné);
  marker nesie slovenský („predobjedn") aj český („předobjedn") tvar.
- **`supplier_stock.confirmed_at` je NIEČO INÉ než `checked_at` a
  automatizácia sa smie pozerať LEN naň.** `checked_at` je čas posledného
  POKUSU (aj neúspešného) a riadi preskakovanie čerstvých odkazov;
  `confirmed_at` je čas posledného ÚSPEŠNÉHO určenia dostupnosti. Keby sa
  čerstvosť potvrdenia merala podľa `checked_at`, opakovane zlyhávajúca
  kontrola by donekonečna predlžovala platnosť dávno neaktuálneho „skladom".
  Z rovnakého dôvodu zlyhaná kontrola `confirmed_at` NEPREPÍŠE na `null` —
  staré potvrdenie má dožiť svojich 48 h, nie zmiznúť pri prvom výpadku siete.
- **`unknown` (stránka sa načítala, ale nič sa z nej nedalo vyčítať) NIE JE
  chýbajúci údaj, ale plnohodnotná odpoveď — a nikdy nesmie nič prepnúť.**
  Majiteľ 3. 8. 2026 výslovne zamietol AI dohady (stará appka posielala
  nečitateľné stránky do OpenAI): čo sa nedá prečítať strojovo, sa ukáže v
  karte „Stránky, ktoré neviem prečítať" a čaká na ľudské rozhodnutie.
- **Voľnému textu stránky sa dôveruje LEN na doménach v `TEXT_AVAILABILITY_RULES`
  (`parse.ts`) — a LEN na VÝREZE, ktorý pravidlo označí za oblasť TOHTO
  produktu, nikdy na celej stránke (issue 223).** Pôvodný plochý zoznam
  `TRUSTED_TEXT_HOSTS` (`constants.ts`) bol ODSTRÁNENÝ — dôveroval CELEJ
  stránke, takže marketingová veta v pätičke huntingshop.eu ("…máme skladom
  ihneď k odberu.", na KAŽDEJ stránke obchodu) robila z každého produktu bez
  výslovného záporu `available`. Nové pravidlo nesie aj VÝREZ (regulárny
  výraz, ktorý vyberie oblasť dostupnosti PRI produkte — pre huntingshop.eu
  detailný `badge-outline-…` štítok BEZ `badge-stock`, ktorý patrí karuselu
  súvisiacich produktov) aj to, čo znamená CHÝBAJÚCI výrez (pre
  huntingshop.eu `unavailable` — produkt bez štítku dostupný nie je).
  Domény predtým v `TRUSTED_TEXT_HOSTS` bez vlastného overeného výrezu
  (`wetland.sk`, `trigona.sk`) touto zmenou STRATILI textovú úroveň úplne a
  končia na `unknown`, kým sa pre ne nenájde a neoverí vlastný výrez —
  zámerný, dokumentovaný ústup, nie chyba.
- **JSON-LD vie KLAMAŤ — na doménach v `VISIBLE_AVAILABILITY_RULES` (`parse.ts`)
  sa krížovo overuje proti viditeľnej dostupnosti PRI produkte (issue 225).**
  odimon.sk hlási v JSON-LD `InStock`, hoci viditeľný prvok
  `.product-availability__value` pri produkte hovorí "Nedostupný". Keď sa obe
  dajú prečítať a NESÚHLASIA, výsledok je `unknown` (stránka si protirečí,
  rozhoduje človek) — nikdy sa nevyhlási `available` na takomto rozpore. Prvý
  výskyt takého prvku v dokumente patrí hlavnému produktu — rovnaká trieda sa
  môže opakovať aj pri súvisiacich produktoch nižšie na stránke.
- **Od 3. 12. 2026 (obchod riadený zásobou) zapisuje restock kanonický riadok
  „predáva sa": IBA `code;pairCode;stock` = `999999`** (`availabilityWrite("selling")`
  zo `shop-availability/states.ts`, `buildRestockCsv`). Bez zásoby > 0 sa
  produkt kúpiť nedá. **Texty dostupnosti sa nezapisujú (rozhodnutie majiteľa
  7. 12. 2026):** obchod má predvolené texty v globálnom nastavení a výslovný
  text v poli riadka ho prepisuje — appka „Skladom" ani „Momentálne vypredané"
  nikdy nezapíše. Po POTVRDENOM hlavnom importe (a zázname `restock_event` +
  `variants.stock`) vyprázdni starý výslovný text PRESNE „Skladom" /
  „Momentálne vypredané" v poliach zapnutých riadkov samostatnými importmi
  `code;availabilityInStock` a `code;availabilityOutOfStock` s
  `applyEmptyValues` 1 (`buildClearAvailabilityCsv`, rozhodnutie per riadok
  `availabilityTextCleanup` nad uloženými textami; pri predobjednávkovom
  kandidátovi aj pole s predobjednávkovým textom, bod o predobjednávke vyššie);
  pole bez riadkov sa vynechá. Zlyhanie vyprázdnenia (mäkké aj výnimka) zapnutie NEZRUŠÍ —
  zaloguje sa a vráti ako `warnings` vo výsledku behu (`job_run.detail`);
  po výnimke sa ďalšie pole neskúša. Iný ručný text (napr. „Do 3 dní") ostáva,
  neblokuje zapnutie a ohlási sa (log + `customAvailabilityTextCodes`).
  `productVisibility` sa NEZAPISUJE (kandidát je vždy `visible`, stĺpec bol
  len potvrdením stavu) ani nič iné. Ďalší import variant prečíta ako `sellable` (round-trip test v
  `states.test.ts`), takže prestane byť kandidátom. Ukončený riadok (od
  rozhodnutia majiteľa 5. 12. 2026 zásoba 0, `availabilityInStock` prázdne,
  `availabilityOutOfStock` „Predaj skončil"; starý tvar s oboma textami tiež)
  je `discontinued`, takže ho restock nevyberie nikdy — kotva na `state`
  (`out_of_stock` alebo predobjednávkový `sellable`); restock ho preto
  nikdy neprepíše na „Skladom". Navyše `noSaleEndedText`
  (`restock/queries.ts`): variant, ktorého KTORÝKOĽVEK uložený text
  dostupnosti (`availability_text`, `availability_in_stock_text`,
  `availability_out_of_stock_text`) obsahuje „skon", sa nevyberie bez ohľadu
  na stav — zmiešaný starý tvar (napr. `availabilityInStock` „Predaj
  skončil" a `availabilityOutOfStock` „Momentálne vypredané" pri zásobe 0)
  sa inak odvodí ako `out_of_stock`. `restock_event.at` je okamih
  POTVRDENÉHO zápisu (nie začiatok behu).
- **Ručne vypnutá veľkosť sa NEZAPNE a nahlási sa (rozhodnutie majiteľa 3. 12. 2026,
  `restock/manual-off.ts`).** Signál „kto vypol": katalógový import zistí
  POKLES ZÁSOBY variantu z > 0 na <= 0 (nový stav `out_of_stock`; meria sa
  zásoba uložená v DB pred zápisom importu, NIE zmena stavu — prvý import po
  zmene odvodenia by inak hromadne „vypol" tisíce variantov). Ak dodávateľ v
  tom čase mal platné potvrdenie `available` (≤ 48 h — tá istá
  `supplierConfirmedAvailable` + `supplierStockOfVariant` ako výber
  kandidátov), vypol ho niekto iný → `variant.manual_off_at` + karta
  `velkost_vypnuta` (dedupKey `velkost-vypnuta:<code>`, odkaz na dodávateľa)
  v tej istej transakcii importu. Dodávateľ dostupnosť nemal / nevedel ju
  prečítať → vypnutie podľa dodávateľa, restock ho zapne ako doteraz. Značka
  vzniká LEN pri variante, ktorý by restock smel zapnúť — JEDNA podmienka
  `restockEligible` (`restock/queries.ts`) pre výber kandidátov aj značku:
  `visible` produkt, nechýba z exportu, bez značky, žiadny uložený text „skon",
  dodávateľ potvrdene má. Pokles zásoby NEVYŽADUJE feed (`feedNotInStock`):
  feed sa obnovuje raz denne a tesne po vypnutí ešte hlási „in stock" — s ním
  by sa skutočné ručné vypnutie nezachytilo a po obnove feedu by ho restock
  zapol; značka navyše je bezpečná. NIKDY pri
  produkte s rozhodnutím Párovania `unavailable`/`discontinued` — tam je
  pokles zásoby vlastný zápis appky (stavový zápis), nie ručné vypnutie, a
  restock ho smie zapnúť. Značka sa zruší a karta sa sama zatvorí, keď
  variant prejde do `sellable` (ručne alebo restockom; pri viacerých skladoch
  zvýšenie skladu dodávateľov, aj z chýbajúcej hodnoty v DB), skončí predaj
  VEĽKOSTI (skrytá veľkosť alebo text „skon“, `isSaleEndedVariant`). Skrytý
  produkt (`discontinued` pre viditeľnosť produktu) ani variant, ktorý dočasne
  zmizne z exportu, značku NEZRUŠIA. **„✓ Vybavené" na karte zruší značku** (rozhodnutie
  majiteľa 6. 12. 2026: majiteľ veľkosti vypína, keď produkt už nechce
  predávať, hoci ho dodávateľ má) — `resolveUpozornenie` v tej istej
  transakcii ako vybavenie karty, LEN pri type `velkost_vypnuta` a LEN pri
  prechode z nevybavenej (kód z dedupKey); restock ju pri najbližšom behu
  zapne. Ak má ostať vypnutá, karta ostane otvorená. Znova sa bez nového
  poklesu zásoby neoznačí (v DB má zásobu 0, východisko je jednorazové).
  **Restock po potvrdenom úspechu zapíše vybraným kódom aj
  `variant.stock = 999999`** (`state` ostáva na importe; v jednej transakcii
  so záznamom `restock_event`) — inak by v DB ostala stará nula a ručné
  vypnutie hneď po prepnutí by import nezachytil ako pokles. **Zápis restocku
  nie je pokles:** `findStockDrops` vynechá kód, ktorému restock potvrdil
  zápis (`restock_event.at`) v okamihu začiatku katalógového importu
  (`options.now`, zachytený PRED stiahnutím exportu) alebo neskôr — export
  stiahnutý pred zápisom ešte nesie starú 0.
  **Jednorazové východisko pri nasadení** (`applyManualOffBaseline`): veľkosti
  vypnuté PRED nasadením pokles zásoby nemajú; PRVÝ prijatý katalógový import
  po nasadení (riadok `restock_manual_off_baseline` ešte neexistuje — vloží ho
  ten istý import v svojej transakcii, `ON CONFLICT DO NOTHING`) označí PO
  zápise variantov (nové odvodenie) a označení chýbajúcich PRESNE tie
  varianty, ktoré by restock v tej chvíli zapol vo vypredanej vetve
  (`soldOutRestockBranch` vrátane `feedNotInStock` + `restockEligible`) —
  tá istá cesta, podmienky aj dedupKey. Vynechá veľkosti, ktorým 0 zapísala
  appka (`app_off_written_at IS NOT NULL`, napr. zrušené „Dodávateľ nemá
  skladom"); ich neskoršie ručné vypnutie zachytí bežný pokles. Okamih určuje riadok v DB, nie čas
  ani migrácia (v čase migrácie má DB ešte staré odvodenie stavu); rollback
  importu vráti aj riadok. Tabuľka je v `TRUNCATE` zozname testov, takže
  východisko beží pri prvom importe KAŽDÉHO testu. **Viac skladov:** samostatný riadok `warehouse` (jeden sklad `default`); vloží
  sa LEN pri nastavenom sklade dodávateľov, ktorý export má a ktorý NIE JE
  prázdny (`StockWatch.empty`: žiadny neukončený riadok exportu v ňom nemá
  kladnú hodnotu) — inak karta `sklad_dodavatelov` „Sklad dodávateľov je
  prázdny…“ (dedupKey `zapis-stavov:sklad-dodavatelov-prazdny`, zatvorí sa
  sama). Prázdny sklad aj neskôr po východisku: poklesy sa neoznačia a riadok
  `warehouse` sa zmaže, takže po vyplnení sa východisko spraví znova. Kým
  riadok východiska neexistuje (`default` pri jednom sklade, `warehouse` pri
  viacerých), restock vráti `stopped` s dôvodom a nič nezapíše
  (`isManualOffBaselineDone`); testy, ktoré púšťajú restock bez
  importu pri zapnutej automatike, riadok vkladajú samy. **Súbeh so stavovým zápisom:** restock drží `STOCK_WRITE_LOCK_KEY`
  (`withStockWriteLock`) od výberu po zápis do DB a tesne pred nahraním znova
  vyradí kódy mimo `automationScope` (`automatedCodes`: značka veľkosti alebo
  rozhodnutie Párovania z tlačidla medzi výberom a nahraním). Starý výslovný
  text sa vyprázdni pri zapnutí AJ vypnutí (`clearLegacyAvailabilityTexts`). `allRestockCandidates` má `manual_off_at IS NULL`,
  takže beh aj overovací zoznam ukazujú tú istú množinu. Skrytá veľkosť
  (`variantVisibility` 0 = predaj skončil) sa nezapne nikdy — je
  `discontinued` a vylúči ju kotva na `state`. Známe obmedzenie: keď majiteľ
  vypne veľkosť skôr, než scraper zachytí výpadok u dodávateľa (staré
  potvrdenie `available` ešte platí), vznikne karta navyše — operátor ju
  posúdi; naopak ručné vypnutie, keď dodávateľ práve nemá, sa od vypnutia
  podľa dodávateľa rozlíšiť nedá. Variant so SKUTOČNOU malou zásobou (nie
  999999), ktorý vypredajú objednávky, kým ho dodávateľ má, sa tiež vyhodnotí
  ako ručne vypnutý (karta namiesto automatického zapnutia).
- **HISTORICKÉ (do 3. 12. 2026): Obe polia dostupnosti sa do Shoptetu
  zapisovali NARAZ, ale `stock` sa nezapisoval VÔBEC (issue 219).** Shoptet zobrazuje `availabilityOutOfStock`,
  keď sklad klesne na nulu (overené v ostrej prevádzke starej appky
  14. 7. 2026), a v tomto obchode je zásoba trvalo nulová — majiteľ skladovú
  logistiku nepoužíva. Preto sa musia nastaviť OBA texty (inak zákazníkovi
  svieti staré „Vypredané"), zatiaľ čo zápis fiktívnej zásoby by do obchodu
  vpísal číslo, ktoré nikto neudržiava. Pôvodné pravidlo hovorilo opak
  („preto aj kladný `stock`") — bolo postavené na predpoklade, že zásoba
  niečo znamená.
- **Nová cesta zápisu CSV do Shoptetu patrí do `shoptet-writeback/csv.ts`, aj
  keď má úplne iné stĺpce** (`buildRestockCsv` vedľa `buildWritebackCsv`) —
  ochrana proti CSV injection (`dataRowToLine`) musí platiť pre KAŽDÚ cestu,
  nikdy sa stĺpce neskladajú mimo tohto modulu.
- **Shoptet export NEMÁ stĺpec s adresou produktu a `guid` je UUID — ale adresa
  sa NEODVODZUJE, BERIE sa z feedu pre porovnávače.** Pôvodné znenie tohto
  pravidla končilo tým, že jedinou cestou je vyhľadávanie podľa kódu
  (`https://www.forestshop.sk/vyhladavanie/?string=<code>`); to platilo len
  dovtedy, kým sa nenašiel zdroj adresy. Od issue 220 ju dodáva
  `https://www.forestshop.sk/google.xml` (podrobne v `.claude/rules/
  shop-feed.md`) a vyhľadávanie ostáva len ako NÁHRADA pre 626 viditeľných
  variantov, ktoré vo feede nie sú. Slovenská cesta `/vyhladavanie/` naďalej
  platí — česká `/vyhledavani/` na tejto doméne vracia 404.
- **Zoznam, podľa ktorého sa človek rozhoduje, MUSÍ stavať na tej istej funkcii
  výberu ako samotný beh.** `listRestockWaiting` aj `selectRestockCandidates`
  volajú spoločnú `allRestockCandidates` (`restock/queries.ts`) — druhá kópia
  podmienok by sa skôr či neskôr rozišla a majiteľ by overil iné produkty, než
  by sa naozaj prepli. Integračný test to drží (`overovací zoznam vylučuje
  detailOnly rovnako ako samotné prepínanie`).
- **`supplier_stock` je od issue 224 kľúčovaná na dvojicu `(link, size_label)`,
  nie len na `link`** — 965 z 2179 odkazov pokrýva VIAC našich variantov
  (rôzne veľkosti), a dodávateľ hlási dostupnosť PO veľkosti. `size_label=''`
  = "dostupnosť CELÉHO odkazu" (jednoveľkostný produkt, alebo doména bez
  `SIZE_AVAILABILITY_RULES` pravidla — nezmenené správanie). `run.ts`'s
  `writeSupplierStockRows` VŽDY vymaže riadky linky mimo aktuálne zapisovanej
  množiny — blanket (`''`) a per-veľkostné riadky sa pre TEN ISTÝ odkaz
  NIKDY nesmú stretnúť naraz, inak by `restock/queries.ts`'s JOIN (`size_label
  = coalesce(variant.size_label,'') OR size_label = ''`) mohol jeden variant
  spárovať s DVOMA riadkami naraz (jeho vlastným aj cudzím blanket riadkom).
- **NÁŠ `variant.size_label` sa NEMUSÍ zhodovať s dodávateľovým textom
  znak-po-znaku — Shoptet ukladá skrátený tvar tej istej veľkosti.**
  Zmerané v produkčnej DB (issue 224): náš `"L-X"` = dodávateľov `"L/XL"`
  (shop.lasting.eu). `matchSizeLabel` (`parse.ts`) preto rozdelí OBE strany
  na časti (oddeľovače preč) a porovná POZIČNE — zhoda platí pri PRESNEJ
  zhode ALEBO keď je jedna časť PREFIXOM druhej na tej istej pozícii ("X" ~
  "XL"), nikdy pri inom počte častí ani pri VIACNÁSOBNEJ (nejednoznačnej)
  zhode. Toto NIE JE AI dohad — je to deterministický, testovaný algoritmus.
- **JSON-LD sa na doméne s `SIZE_AVAILABILITY_RULES` pravidlom (issue 224:
  `shop.lasting.eu`, PrestaShop) NIKDY neberie ako dostupnosť KONKRÉTNEJ
  veľkosti — hlási len JEDNU (predvolenú/`checked`) veľkosť a vie byť s
  vlastným per-veľkostným zoznamom v priamom rozpore** (živý dôkaz: JSON-LD
  hlásil `InStock` pre veľkosť, ktorej vlastný `<li class="sklademNE">`
  zoznam hovorí opak). `parseSizeAvailability` číta zoznam veľkostí PRIAMO
  (trieda `sklademANO`/`sklademNE`, veľkosť v `title=""`) a keď taký zoznam
  existuje, `parsePage` (JSON-LD/meta/text) sa pre tento odkaz vôbec
  nepoužije — rovnaká disciplína ako issue 223/225's textové/viditeľné
  pravidlá, len na ÚROVNI veľkosti namiesto úrovne stránky.
- **Na `shop.lasting.eu` (PrestaShop) TÁ ISTÁ trieda `class="clearfix
  product-variants-item"` nesie AŽ TRI rôzne atribútové skupiny na jednej
  stránke naraz — Odstín (shade), VELIKOST (size), Barva (color) — code
  review issue 224 to odhalil naživo. Rozlišuje ich AŽ vlastný popisok
  `<span class="control-label">VELIKOST…`, a kontrola popisku MUSÍ byť
  ukotvená (`^`) HNEĎ za otváracou značkou danej skupiny — široké okno
  "obsahuje niekde v okolí" zasiahne aj do popisku NASLEDUJÚCEJ skupiny,
  keď je tá predchádzajúca krátka. Rovnaká trieda chyby ako issue 223's
  huntingshop.eu karuselová kolízia — pri KAŽDOM ďalšom per-domain
  extraktore over, či zdieľaná CSS trieda naozaj patrí LEN tomu, čo si
  myslíš, alebo aj iným skupinám/blokom na tej istej stránke.
- **`MAX_PAGE_BYTES` (2 MB pri zavedení issue 212, teraz 5 MB) sa dá
  prekročiť aj na REÁLNE malom produkte — whitespace-bloat v dodávateľovej
  šablóne, nie objem skutočného obsahu.** Odhalené AŽ post-deploy overením
  proti nasadenej appke (issue 224): `shop.lasting.eu`'s BONY čiapka má
  celú stránku 2 180 285 bajtov, takmer výhradne z opakovaného whitespace
  v "Odstín" skupine (skutočný obsah po zošmiznutí medzier ~168 000
  bajtov). Keďže JSON-LD sedí blízko začiatku `<head>` a per-veľkostný
  zoznam AŽ ZA touto bloatovanou skupinou, orezaná fixtúra ANI orezaný
  vzorkový test tento problém odhaliť NEMÔŽE — fixtúra je z definície
  malá. **Test na KAŽDÝ ďalší per-domain extraktor, ktorý číta niečo
  BLIŽŠIE KU KONCU stránky než JSON-LD:** over živo proti NASADENEJ appke
  (nie proti vlastnému uncapped curl-u), že sa dáta cez `MAX_PAGE_BYTES`
  strop skutočne dostanú — orezaná fixtúra to nezaručí.
- **Nová tabuľka MUSÍ pribudnúť do `TRUNCATE` zoznamu v
  `tests/helpers/db.ts`, inak testy zlyhajú AŽ pri druhom behu.** Pri #212 to
  bolo obzvlášť zákerné: prvý beh prešiel (prázdna tabuľka), druhý beh našiel
  vlastné čerstvé zápisy z prvého behu, vyhodnotil ich ako platné potvrdenia
  a preskočil VŠETKY odkazy — testy padli na „skipped 2, checked 0" bez
  akejkoľvek zmeny kódu.
- **`fetchSupplierPage` (`page-fetcher.ts`) dekóduje KAŽDÚ stránku ako
  `TextDecoder("utf-8")`, bez ohľadu na skutočnú `Content-Type; charset=`
  hlavičku.** `trigona.sk` (issue 230) posiela `windows-1250` — pri UTF-8
  dekódovaní windows-1250 bajtov sa diakritika (á/é/š/ť/…) zmení na mojibake
  (nesprávne, ale DETERMINISTICKY nesprávne znaky), zatiaľ čo ČISTO ASCII
  úseky (hex farby, triedy, číselné ID) ostávajú nedotknuté — ASCII bajty sú
  v UTF-8 aj vo windows-1250 identické. **Nový `extractRegion`/text-based
  extraktor na doméne s neznámou/nie-UTF-8 charset hlavičkou preto NESMIE
  hľadať/porovnávať diakritický text priamo z `html`** (napr. "Na sklade"
  ako reťazec by na trigona.sk fungoval len náhodou) — over `Content-Type`
  hlavičku (`curl -sI`) PRED písaním extraktora, a ak je iná než UTF-8,
  postav rozlíšenie na ASCII-only signáli (farba, trieda, číselné ID), nikdy
  na diakritickom texte. `trigonaStockRegion` preto číta farbu `#00b020`/
  `#024bbd` z `style="color: …"` namiesto porovnávania slov "Na sklade"/
  "1 - 4 týždne" priamo.
- **Krížová kontrola nášho odvodeného stavu proti Shoptetovmu vlastnému feedu
  (issue 226) sa počíta VŽDY NAŽIVO (`modules/catalog/feed-cross-check.ts`'s
  `findFeedStateConflicts`), nikdy do vlastnej perzistovanej tabuľky.**
  Dôvod: `shop_product_url` sa obnovuje DENNE (03:50), katalógový import
  HODINOVO (:20, `.claude/rules/scheduler.md`) — perzistovaná snímka
  rozporov spred hodiny by bola presne ten istý problém ("zastaraný
  odvodený stav"), aký sa touto funkciou rieši. Rovnaký architektonický vzor
  ako `allRestockCandidates`/`listRestockWaiting` nižšie — vždy odvoď zo
  živého stavu DB. `restock/queries.ts`'s kandidát (vždy `out_of_stock`) sa
  vylúči len keď feed hovorí `"in stock"` (`FEED_IN_STOCK`, exportované z
  `feed-cross-check.ts`, nikdy vlastný literál v `restock/queries.ts` —
  jeden zdroj pravdy pre string) — opačný smer rozporu (naše `sellable`
  proti feedovému `"out of stock"`) je pre KANDIDÁTOV irelevantný (kandidát
  je vždy `out_of_stock`), ale stále sa počíta do celkového čísla na
  obrazovke. Chýbajúci feed riadok (626 variantov, issue 220) sa MUSÍ
  vylúčiť explicitným `isNull(...) OR ne(...)` — samotné `!= 'in stock'`
  proti NULL vyhodnotí SQL na NULL, čo WHERE ticho zahodí (nie `false`).
- **Overený PROTIPÓL sa niekedy nedá nájsť aj napriek dôkladnému hľadaniu —
  vtedy sa pravidlo NEPRIDÁVA, nie hádá.** Issue 230: pre `trigona.sk` sa
  naživo overili OBE polarity (31 vzoriek, farba `#00b020`/`#024bbd`
  krížovo overená proti JSON-LD na TOM ISTOM produkte) → pravidlo pridané.
  Pre `wetland.sk` sa pri issue 230 naživo overilo 67+ reálnych
  produktových stránok naprieč 3 kategóriami a VŽDY mal produkt rovnaký
  ("success") štítok — ani JEDEN overený vypredaný príklad sa vtedy
  nenašiel, takže sa pravidlo NEPRIDALO. **Toto sa issue 549 VYRIEŠILO** —
  dôvod, prečo bola doména „vždy skladom", bol `allow_oosp:1`: VIDITEĽNÝ
  štítok/pole `availability` sú konštantné, ale skutočný stav nesie
  `data-product.quantity` (viď nasledujúci bullet). Vzor na ĎALŠIU doménu
  bez overeného protipólu: rovnaký postup, nie dohad podľa analógie s inou
  doménou — a keď „vždy skladom" pochádza z `allow_oosp:1` (PrestaShop
  predaj-aj-pri-nule), hľadaj číselný `quantity`, nie viditeľný štítok.
- **`wetland.sk` (PrestaShop 1.7/8, issue 549) — rozhoduje
  `data-product.quantity` + krížová kontrola JSON-LD, NIKDY viditeľný štítok
  ani pole `availability`.** Doména má `allow_oosp:1` (predaj povolený aj pri
  nulovej zásobe), takže pole `availability` v `data-product` JSON aj CSS
  odznak `.success` sú KONŠTANTNE „available"/skladom pre skladový AJ
  vypredaný tovar (preto issue 230 nenašla protipól). Dva rozhodujúce
  nezávislé signály (naživo overené 18. 9. 2026): (1) `data-product.quantity`
  z `<div id="product-details" data-product="…">` (skladom 8 / vypredané 0),
  (2) JSON-LD `offers.availability` token (InStock vs BackOrder). Pravidlo
  (`wetlandVisibleAvailability` v `availability-domain-rules.ts`,
  `VISIBLE_AVAILABILITY_RULES`) číta LEN `quantity` (`≥1` available, `≤0`
  unavailable, chýba → `unknown`) a `availability_message` ako
  `availabilityText`; krížovú kontrolu proti JSON-LD robí `parsePage` (rozpor
  quantity vs JSON-LD → `unknown`, rovnaká VISIBLE mechanika ako odimon.sk
  issue 225). **Atribút `data-product` je HTML-escapovaný JSON —
  HTML-unescape (`unescapeHtmlAttr`) PRED `JSON.parse`; `&amp;` sa nahrádza
  AKO POSLEDNÉ.** `null` (nechá generickú vetvu) sa vracia LEN keď na stránke
  NIE JE `product-details` blok; blok BEZ čitateľného quantity → `unknown`
  hit, nikdy tichý ústup na samotný JSON-LD. **Fáza 1 číta dostupnosť
  KOMBINÁCIE zvolenej príponou URL `-<id_product>-<id_product_attribute>`
  (nie po veľkostiach)** — per-veľkosť enumerácia cez `associatedVariants` je
  fáza 2 (samostatný ticket). Charset stránky je UTF-8 (overené `curl -sI`),
  takže žiadny windows-1250 mojibake problém ako trigona.sk.
- **`wetland.sk` (issue 551) je aj v `SIZE_AVAILABILITY_RULES` — pre kombináciu
  z odkazu zapisuje PER-VEĽKOSŤ riadok, nie plošný `''`.** Stránka wetland.sk
  (PrestaShop) ukazuje VŽDY JEDNU kombináciu — tú z prípony odkazu
  `-<id_product>-<id_product_attribute>` — a jej veľkosť je v
  `data-product.attributes[*].name` (napr. „39/40"). Issue 549 čítal správnu
  dostupnosť, ale zapisoval ju ako plošný riadok (`size_label=''`, bol LEN vo
  `VISIBLE_AVAILABILITY_RULES`), takže `restock/queries.ts` blanket-párovanie
  prepínalo VŠETKY naše veľkosti toho odkazu (živý bug PROD 18. 9. 2026: 3 zo
  4 kandidátov mali inú veľkosť než skladovú). Fix: `wetlandSizeList`
  (`parse.ts`, `SIZE_AVAILABILITY_RULES`) číta cez zdieľané
  `readWetlandCombination` (`availability-domain-rules.ts`) dostupnosť
  (quantity + krížová kontrola JSON-LD z issue 549, robí ju SÁM čítač — nie
  `parsePage`, ktorý per-veľkosť vetva na dostupnosť nevolá) AJ názvy hodnôt
  kombinácie z `attributes`, a vráti JEDNU položku na názov. `run.ts`'s
  per-veľkosť vetva (`sizeList !== null && ourSizes.length > 0`) potom cez
  `matchSizeLabel` spáruje LEN našu zhodnú veľkosť; ostatné → `unknown` (ako
  lasting/chiruca). Rozpor quantity vs JSON-LD ALEBO nečitateľné quantity →
  čítač vráti prázdno → beh padne na blanket vetvu → `unknown` (fail-closed).
  **Produkt BEZ `attributes` (jednoveľkostný — pero, opasok, olej) → čítač
  vráti prázdno → `parseSizeAvailability` `null` → `run.ts` blanket vetva
  (`ourSizes.length === 0`) zapíše plošný riadok `''` PRESNE ako issue 549** —
  preto `wetlandVisibleAvailability` ZOSTÁVA aj vo `VISIBLE_AVAILABILITY_RULES`
  (obsluhuje blanket cestu cez `parsePage`), nebolo z neho ODOBRANÉ; odobrať
  by znamenalo pre no-size wetland buď fail-closed `unknown`, alebo dôveru
  samotnému (klamúcemu) JSON-LD — čo issue 549 zakazuje. `readWetlandCombination`
  vracia LEN hodnoty VEĽKOSTNEJ skupiny (`group`/`public_group` „Veľkosť"/
  „Velikost", `isWetlandSizeGroup`) — farba/odtieň sa vylúči, inak by názov
  farby („Limetka" → token „LIMETKA") mohol cez prefixové párovanie
  `matchSizeLabel` sadnúť na našu krátku veľkosť („L") a prepnúť veľkosť, ktorú
  stránka nezobrazila (code review issue 551). Naživo overené 19. 9. 2026:
  wetland modeluje KAŽDÚ farbu ako samostatný produkt (iné `id_product`), takže
  reálna kombinácia nesie len veľkostný atribút — filter je obrana do hĺbky. **Enumerácia VŠETKÝCH kombinácií (aj tých, ktoré uložený
  odkaz neukazuje) je fáza 2 — HOTOVÁ v issue 552 (`action=refresh` GET per
  veľkosť, viď bullet nižšie); tento #551 fix rieši len kombináciu z odkazu.**
- **Plošný riadok (`size_label=''`) na doméne s `SIZE_AVAILABILITY_RULES`
  pravidlom, pre ktorú MÁME naše veľkosti, NIE JE čerstvý — issue 551
  dodatok.** `run.ts`'s `isLinkFresh` (nie `isFresh`) má navyše podmienku:
  keď má host pravidlo (`hasSizeAvailabilityRule`, `parse.ts`) A
  `ourSizesByLink.get(link)` je neprázdne A linka má plošný riadok, linka sa
  NEBERIE ako čerstvá, aj keby `confirmed_at` bolo mladšie než
  `MAX_AGE_HOURS`. Dôvod: taký plošný riadok mohla zapísať len STARŠIA
  verzia pravidla (pred #551), keď wetland.sk ešte nebolo v
  `SIZE_AVAILABILITY_RULES` — bez tejto podmienky by ho nočný beh preskočil
  ako čerstvý a `restock/queries.ts`'s blanket-párovanie (`size_label=''` OR
  vetva) by prepínalo VŠETKY naše veľkosti toho odkazu až do vypršania 20 h
  (živý PROD bug 18. 9. 2026: 3 zo 4 kandidátov mali cudziu veľkosť aj po
  nasadení samotného #551 fixu). Nasledujúci beh linku prečíta znovu a
  `writeSupplierStockRows` plošný riadok nahradí per-veľkosť riadkami.
  **Samoopravné pre KAŽDÚ budúcu doménu** prechádzajúcu z plošného na
  per-veľkosť pravidlo (tthunt.sk, pyra.eu) — bez zásahu do DB. Odkazy BEZ
  našich veľkostí (jednoveľkostné — Ballistol olej) si plošný riadok +
  normálnu čerstvosť držia nezmenené.
- **`wetland.sk` FÁZA 2 (issue 552) — enumerácia VŠETKÝCH veľkostí cez
  PrestaShop `action=refresh` GET per veľkosť.** Bázová stránka ukazuje len
  JEDNU kombináciu (z prípony odkazu), ale nesie `<select id="group_1"
  name="group[N]">` so VŠETKÝMI veľkosťami (`<option value="<id_attribute>">`)
  a `id_product` v `data-product`. `SIZE_AVAILABILITY_RULES` wetland pravidlo
  dostalo voliteľný `enumerate: CombinationEnumerator` (`parse.ts`), ktorého
  host-špecifické funkcie žijú v `availability-domain-rules.ts`:
  `wetlandEnumerateCombinations` (z base stránky vyrobí refresh URL per
  veľkosť — číslo skupiny N sa berie z `name="group[N]"`, nie natvrdo),
  `unwrapWetlandCombinationResponse` (z JSON odpovede vyberie `product_details`
  HTML) a `wetlandSuffixMismatch` (diagnostika zastaranej prípony). `run.ts` po
  base GET zavolá enumeráciu cez TEN ISTÝ fetch klient + `PER_HOST_DELAY_MS`,
  odpovede rozbalí, prečíta existujúcim `readWetlandCombination`/`wetlandSizeList`
  (ZNOVUPOUŽITIE parsera, bez forku) a zlúči (`mergeSizeAvailability` — dedup
  podľa názvu, rozpor dostupnosti zahodí = fail-closed). Zapíšu sa per-veľkosť
  riadky pre VŠETKY naše veľkosti (`matchSizeLabel`), chýbajúce → `unknown`.
  Kľúčové zistenia (naživo overené 18. 9. 2026, produkt 369, 9 veľkostí):
  - **`action=refresh` je PLAIN GET** (`?ajax=1&action=refresh&id_product=<id>&
    group[N]=<id_attribute>&quantity_wanted=1`) — bez cookies, bez XHR
    hlavičky; vráti JSON s `id_product_attribute`, `product_url`,
    `product_details` (ten istý `<div id="product-details" data-product=…>` s
    `quantity` + `attributes` POŽADOVANEJ veľkosti). **BEZ JSON-LD** → per-veľkosť
    `quantity` je primárny signál, JSON-LD krížová kontrola ostáva len na base
    stránke (predvolená kombinácia, `wetlandSizeList`'s `fromJsonLd` check).
  - **`data-product.images[*].associatedVariants` nesie IBA zoznam
    `id_product_attribute` (reťazce), žiadne množstvo/názov/URL** — ako zdroj
    skladu NEPOUŽITEĽNÉ (preto Prístup 1 čerpá zoznam veľkostí zo `<select>`u,
    nie z tohto poľa). `associatedVariants` NIE JE top-level pole `data-product`.
  - **`data-product.availability` je KONŠTANTNE `"available"` aj pri
    `quantity 0`** (`allow_oosp:1`) — vypredaná veľkosť má navyše hlášku
    „Centrálny sklad – doručenie do 3–5 dní"; NIKDY sa nečíta pole
    `availability`, rozhoduje `quantity` (`≥1` available, `≤0` unavailable).
  - **Zastaraná prípona `-<id_product>-<ipa>` sa 301-presmeruje na PREDVOLENÚ
    kombináciu** (napr. zrušená veľkosť), takže fáza 1 mohla hlásiť sklad
    CUDZEJ veľkosti — `wetlandSuffixMismatch` (base ipa ≠ prípona ipa) sa
    LOGUJE ako varovanie; enumerácia zo `<select>`u je proti tomu imúnna.
  - **Náklady:** ~1 + N requestov per odkaz (N = počet veľkostí), payload
    ~73 KB/refresh (3× menej než combination-URL GET ~210 KB). Pri 315 wetland
    odkazoch (248 rôznych `id_product`, 59 bez veľkostí) je to ~1300–1800
    requestov navyše → +35–50 min pri `PER_HOST_DELAY_MS` 1500 ms.
    `job_run.detail` teraz nesie `hostStats` (`requests`/`enumerationRequests`/
    `elapsedMs` per host) — sleduj, či nočný beh nepresiahne 2 h; ak áno,
    follow-up: wetland-špecifický delay alebo cache. `hosts` ostáva pre spätnú
    kompatibilitu UI, `hostStats` je len navyše (`runResultSchema` v
    `supplierStockApi.ts` je `z.object` → neznáme kľúče strippuje, UI nezmenené).
    **`elapsedMs` NIE JE spoľahlivá miera záťaže hosta (issue 561, Nález 1,
    21. 9. 2026):** je to wall-clock medzi PRVÝM a POSLEDNÝM requestom hosta v
    sériovej slučke, a odkazy sú zoradené podľa URL. Host, ktorý má odkazy AJ
    `https://host/…` AJ `https://www.host/…` (trigona.sk, wetland.sk), ich
    `hostOf` zlúči pod JEDEN host, ale v zoradenom poradí ležia ĎALEKO od seba —
    medzi nimi bežia CUDZIE hosty, ktorých čas sa započíta do `elapsedMs`. Preto
    `requests`/`enumerationRequests`/`enumerationSkipped` sú spoľahlivé, ale
    `elapsedMs` má zmysel LEN pri hostoch bez www/non-www miešania. Konkrétne
    trigona.sk „48 min" bol tento artefakt — živé sondy uložených trigona
    odkazov odpovedajú za 0,15–0,23 s (73 kB, 177/178 riadkov ok), NIE je to
    pomalý host. Pri triáži „ktorý host beh spomaľuje" ver počtu requestov,
    nie `elapsedMs`, kým si neoveril, že host nemá www/non-www miešanie.
  - Enumeračný hák je GENERICKÝ (`CombinationEnumerator`) — ĎALŠÍ PrestaShop
    host (tthunt.sk/pyra.eu, #555) ho dostane za cenu jednej funkcie
    (`targets`/`unwrap`). Produkt bez veľkostného `<select>`u (jednoveľkostný)
    → `targets` prázdne → padne na plošný riadok fázy 1 (nezmenené).
- **NÁŠ VLASTNÝ e-shop (`forestshop.sk`) sa dokáže omylom dostať do
  `supplier_stock` presne tou istou cestou ako skutočný dodávateľ — issue
  227, 21 odkazov** — `extractSupplierLink` (`catalog/supplier-link.ts`)
  vytiahne AKÚKOĽVEK URL z `internalNote`, bez ohľadu na to, či ide o
  dodávateľa. Fix: `run.ts`'s `collectSupplierLinks` vylučuje `hostOf(url)
  === OWN_SHOP_HOST` (a jeho poddomény) PRI ZBERE, nikdy sa teda nedostane
  ani do prvého fetchu; `runSupplierStockLocked` navyše pri KAŽDOM behu
  vymaže staré riadky s týmto hostom (z behov PRED opravou) — inak by
  tvárili ako "nečitateľná dodávateľská doména" navždy. Počet vylúčených
  odkazov (`countOwnShopLinks`, živo z `internalNote`) sa ukazuje na
  obrazovke ako „Vlastný e-shop (nie dodávateľ)" — vylúčenie NIKDY nie je
  tiché. Ďalší podobný nález (iný vlastný/interný odkaz omylom vytiahnutý
  z voľného textu): rovnaký vzor — vylúčiť PRI ZBERE podľa hosta, vyčistiť
  staré riadky, ukázať počet, nikdy len ticho prestať zapisovať nové.
- **Zdroje populácie zberu (`collectSupplierLinks`, `run.ts`) — od issue 448
  EFEKTÍVNE odkazy, nie surový `internalNote`:** populácia = `resolveEffectiveSupplierLink`
  (`modules/orders/effective-supplier-link.ts` — override `product_supplier_link_override`
  ∪ URL vytiahnutá z `products.internalNote`) ∪ split `pairing_variant_link`
  (`pairing_decision.status='split'`, issue 423). Pred issue 448 čítal
  `collectSupplierLinks` LEN surový `internalNote` (`.where(isNotNull(internalNote))`)
  a bol JEDINÝ z čítacích ciest, čo `resolveEffectiveSupplierLink` NEVOLAL —
  potvrdený odkaz z Párovania zapísaný do override tabuľky (`product_supplier_link_override`)
  bol pre nočný zber neviditeľný až do Shoptet writebacku + ďalšieho catalog syncu
  (betalov: 35 produktov s poznámkou „betalov", ale len 11 s URL v poznámke;
  zvyšných 24 čaká na napárovanie, po ktorom sa override odkaz teraz zoberie
  OKAMŽITE). `.where(isNotNull(internalNote))` filter je odstránený — produkt
  s override ale bez poznámky by sa inak minul. `hostOf` normalizácia +
  vylúčenie vlastného e-shopu (issue 227) platia rovnako na efektívny odkaz.
  Efektívna linka je čistá JS funkcia (regex + coalesce), preto „načítaj do JS"
  vzor (rovnako ako `computeCatalogCoverage`/`determineReviewPopulationKeys`),
  nie SQL JOIN, ktorý by zaviedol druhú rozíditeľnú definíciu.
- **Efektívny odkaz na dodávateľa má JEDNU definíciu na každej strane, obe v
  `modules/orders/effective-supplier-link.ts` (issue 565):** JS
  `resolveEffectiveSupplierLink` (čítacie cesty: orders, mail, nedostupne,
  pairing-review, product-links, coverage, `collectSupplierLinks`) a SQL
  `effectiveSupplierLinkSql` (množinové dopyty, kde sa odkaz musí počítať priamo
  v SQL). Poradie oboch je ZHODNÉ: split `pairing_variant_link.url`
  (`pairing_decision.status='split'`) → `product_supplier_link_override.url`
  (DOSLOVNE, bez orezania — je to čistá URL, nie voľný text) → prvá URL z
  `product.internal_note` (orezaná ako v `supplier-link.ts`). **Jediný SQL
  konzument dnes je `restock/queries.ts`** (`allRestockCandidates` — kandidát aj
  overovací zoznam bežia cez ten istý `link = effectiveSupplierLinkSql` v ON
  klauzule `supplier_stock` innerJoinu; tabuľky `product_supplier_link_override`
  / `pairing_variant_link` / `pairing_decision` sú preto v JOIN zozname PRED tým
  innerJoinom). Pred issue 565 mal `restock/queries.ts` VLASTNÚ SQL kópiu
  coalesce BEZ override — napísanú pred issue 448 — takže produkt s override
  odkazom (Vyhľadať → detail, issue 239/240) sa scrapoval, ale reštok ho pri
  prepínaní Vypredané → Skladom nikdy nenašiel. Nový množinový konzument
  efektívneho odkazu importuje `effectiveSupplierLinkSql`, nikdy si nepíše ďalšiu
  kópiu coalesce.
- **Ten istý Shoptet FRONTEND ŠABLÓNOVÝ prvok (`<span class="availability-
  label" ... data-testid="labelAvailability">`) sa opakuje NAPRIEČ VIACERÝMI
  nezávislými doménami (issue 227: `virginiashop.sk`, `tenolix.cz`,
  `luko.cz`) — jeden zdieľaný extraktor (`shoptetLabelAvailability` v
  `parse.ts`) pokrýva všetky tri naraz, namiesto samostatného pravidla na
  doménu.** Farba (`#009901`/`#cb0000`) rozhoduje len VIZUÁLNE — samotné
  ČÍTANIE ide cez text vnútri `<span>` (napr. "Skladom"/"Skladem"/
  "Momentálne(ě) nedostupné") a existujúci `availabilityFromText`, žiadna
  nová farebná mapovacia logika netreba (na rozdiel od `trigona.sk`, kde
  text sám osebe nestačil a rozhodovala farba). Tento `data-testid` sa
  VÔBEC nevykresľuje na VIACVARIANTOVÝCH produktoch (viac veľkostí/farieb
  naraz — každá veľkosť má VLASTNÝ `<span class="availability-label">` BEZ
  `data-testid`, JS ich prepína cez `parameter-dependent`/`no-display`
  triedy) — taký produkt ostáva `unknown` presne ako predtým
  (`whenRegionMissing: "unknown"`), nikdy sa nehádaj z niektorej z
  viacerých zhôd. `luko.cz` má tento jav VÄČŠINOVO (35 z 36 sledovaných
  odkazov sú viacveľkostné košele) — čitateľnosť tejto domény preto ostáva
  nízka aj po tejto zmene; skutočný pokrok by vyžadoval mapovanie
  číselných JS parameter-ID na konkrétnu veľkosť (podobné, ale iné, než
  `shop.lasting.eu`'s `title=""` atribút), mimo rozsahu tohto ticketu.
- **Per-domain textový extraktor (`TextAvailabilityRule.extractRegion`,
  `parse.ts`), ktorého markup nesie ČÍSELNÉ ID produktu (napr. trigona.sk's
  `id="StockCountText<ID>"`), MUSÍ toto ID krížovo overiť proti ID/slugu v
  scrapovanej `url` — nikdy sa nespoliehať LEN na empirický dôkaz "na N
  vzorkách sa vyskytlo vždy práve raz" (issue 241, code review na issue
  230).** `extractRegion` dostáva od issue 241 aj `url`
  (`(html, url) => string | null`); `trigonaStockRegion` vytiahne číslo
  produktu z `p-<ID>.xhtml` a cez `matchAll` (nie `.exec`) prejde VŠETKY
  výskyty, vyberie ten, čo sedí — inak by súvisiaci produkt s rovnakou
  značkou VYŠŠIE na stránke dal ISTO ZLÚ odpoveď, nie `unknown`. Dva
  zhodné-ID výskyty s ROZDIELNOU farbou sú tiež nejednoznačné → `unknown`
  (rovnaká disciplína ako `matchSizeLabel`). Extraktor BEZ takého ID v
  markupe (napr. `huntingshopDetailBadges`'s CSS-triedové vylúčenie,
  `fomeiAvailabilityRegion`'s "pred nadpisom Súvisiace") `url` nepotrebuje
  a nemusí ho ani deklarovať vo svojej signatúre — funkcia s menej
  parametrami je platný podtyp funkcie s viac parametrami v TypeScripte.
  **Reálne uložené trigona.sk odkazy v tomto repozitári sú často
  KATEGÓRIOVÉ** (`https://trigona.sk/smith-s/polovnicke/c199`,
  `supplier-link.test.ts`), nie `p-<ID>.xhtml` — vtedy sa ID vôbec
  nevytiahne a text fallback je vždy `unknown`, aj keď stránka nesie
  platný štítok (zámerné, nie regresia — over pri ĎALŠOM podobnom
  extraktore, či reálne uložené odkazy vôbec majú tvar, z ktorého sa dá
  ID vytiahnuť).
- **Český tvar "Momentálně nedostupné" (mäkké `ě`) je INÝ reťazec než
  slovenské "momentálne nedostupné" — `OUT_KEYWORDS` (`parse.ts`) potrebuje
  OBA, `.includes()` porovnanie nevidí medzi nimi žiadnu podobnosť** (issue
  227, `tenolix.cz`). Test na KAŽDÝ ďalší český text: over diakritiku
  znak-po-znaku voči slovenskému tvaru, nikdy nepredpokladaj, že jeden
  zoznam kľúčových slov pokryje obe reči automaticky.
- **Rovnaká karuselová kolízia ako `huntingshop.eu` (issue 223) sa vie
  zopakovať aj na SCHEMA.ORG MIKRODÁTACH (`<link itemprop="availability"
  href="...">`), nielen na voľnom texte — `fomei.com` (issue 227) má túto
  značku 10-11× na stránke (hlavný produkt + karusel "Súvisiace" nižšie).**
  Fix je identický princíp ako `odimon.sk` (issue 225, "prvý výskyt patrí
  hlavnému produktu"): hľadať LEN PRED nadpisom `>Súvisiace<`
  (`fomeiAvailabilityRegion` v `parse.ts`). Rozhoduje TRIEDA
  (`availability--inStock`/`availability--noStock`), nikdy viditeľný text —
  ten sa medzi produktmi líši ("na dotaz" pri `noStock` nie je vždy rovnaké
  slovo). Test na KAŽDÚ ďalšiu doménu s opakovaným mikrodátovým/textovým
  prvkom naprieč stránkou: nájdi nadpis podobný "Súvisiace"/"Odporúčame" a
  obmedz hľadanie na oblasť PRED ním, nikdy na celý dokument.
- **`chiruca.sk` (issue 227) nesie veľkosť AJ dostupnosť v JEDNOM viditeľnom
  texte `<option>` prvku (`<select id="simple-variants-select">`, "Veľkosť:
  38 - Vypredané (€100)") — na rozdiel od `shop.lasting.eu` (issue 224) tu
  netreba hľadať skupinovú hranicu ani popisok, celý `<select>` patrí
  jednému produktu, každý `<option>` je presne jedna veľkosť.** Dostupnosť
  sa číta z TEXTU (cez `availabilityFromText`), nikdy z `data-stock`
  atribútu (`-1`/`-2`) — ten by bol dohad bez preukázateľného mapovania,
  zatiaľ čo text je presne to, čo vidí zákazník. Naše `variant.size_label`
  sú u `chiruca.sk` holé čísla ("37".."47"), zhodujú sa priamo s
  dodávateľovým "Veľkosť: NN" bez potreby `matchSizeLabel`'s tolerantného
  porovnávania.
- **Per-doménové pravidlá (`TEXT_AVAILABILITY_RULES`/
  `VISIBLE_AVAILABILITY_RULES`) a ich extraktory od issue 307 žijú v
  `availability-domain-rules.ts`, NIE v `parse.ts`** — vyčlenené, lebo
  pridanie ďalších domén posunulo oba súbory (aj `parse.ts`, aj
  `parse.test.ts`) cez eslint `max-lines: 400` (`.claude/rules/testing.md`).
  `parse.ts` nesie generický algoritmus (`parsePage`, `fromJsonLd`,
  `fromMetaTags`, veľkostné pravidlá); `availability-domain-rules.ts` nesie
  per-doménovú znalosť. **Prvá verzia mala tieto dva súbory navzájom
  importované** (parse.ts → `textAvailabilityRuleFor`/`visibleAvailabilityFor`;
  availability-domain-rules.ts → `availabilityFromText`/`SupplierAvailability`
  späť z parse.ts) — funkčne bezpečný cyklický import (nič sa nevyhodnocuje na
  module-top-level v konfliktnom poradí), ale code review na issue 307 ho
  označil za krehký (budúci top-level kód v ktoromkoľvek súbore by ho mohol
  ticho rozbiť) a odporučil radšej mechanickú extrakciu. **Fix: tretí súbor
  `availability-primitives.ts`** nesie `SupplierAvailability` typ, `hostOf`,
  `availabilityFromText` a `decodeNumericEntities` — oba ostatné súbory naň
  závisia JEDNÝM smerom, žiadny cyklus. Nová doména pribúda do
  `availability-domain-rules.ts` (import z `availability-primitives.ts`,
  NIKDY z `parse.ts`), testy pre ňu do `parse-issue307.test.ts` (alebo
  ďalšieho tematicky vyčleneného súboru, ak by aj tento prerástol limit) —
  nikdy naspäť do `parse.ts`.
- **Číselné HTML entity (`&#xHH;`/`&#DDD;`) sa v extraktore dostupnosti
  MUSIA DEKÓDOVAŤ na skutočný znak (`decodeNumericEntities` v
  `availability-primitives.ts`), NIKDY len nevyprázdniť.** Code review na
  issue 307 odhalilo, že `roslerStockRegion`'s pôvodné vyprázdnenie
  (skopírované z ikonkového vyprázdnenia v `lesonaVisibleAvailability`, kde
  je SPRÁVNE — ide o Material-Icons kódové body v Private Use Area, nie o
  skutočný text) na `rosler.sk` ticho rozbíjalo diakritiku: doména kóduje
  KAŽDÚ diakritiku takto (naživo overené — "dn&#xED;" = "dní", "ma&#xE1;" =
  "malá", "no&#x17E;e" = "nože"), takže "vypredan&#xE9;" by sa vyprázdnením
  zmenilo na "vypredan " — nezhoduje sa so ŽIADNYM slovom v
  `OUT_KEYWORDS`, extraktor by ticho spadol na `unknown` namiesto
  `unavailable`. Skutočné dekódovanie funguje rovnako správne pre OBA
  prípady (diakritika → skutočný znak, ikonkový bod → neviditeľný PUA
  znak, ktorý sa nezhoduje so žiadnym slovom) — jedna zdieľaná funkcia,
  žiadna špeciálna vetva pre "tento typ entity vyprázdni, tamten dekóduj".
  Regresný test: `rosler-vypredane-noz-entita.html` (mechanizmus, nie
  naživo overená vzorka — genuinný vypredaný text sa na rosler.sk naživo
  nenašiel). Test pri KAŽDOM ďalšom extraktore, ktorý číta text z domény s
  neznámou entity-kódovacou konvenciou: over PRIAMO na živom `curl`u, či sa
  diakritika posiela ako entita alebo priamy UTF-8 znak (`grep -o
  '&#x[0-9A-Fa-f]*;' subor.html`), skôr než sa entita jednoducho vyprázdni.
- **Testovacia fixtúra, ktorej VLASTNÝ opisný HTML komentár cituje presne tú
  istú atribútovú syntax, akú hľadá jej vlastný regex, môže OMYLOM zhodiť
  test na SEBE SAMEJ — regex nájde zhodu vo VLASTNOM komentári fixtúry, nie
  v reálnom markupe nižšie.** Zistené issue 307 pri písaní `lesona-*.html`
  fixtúr: komentár opisujúci `<span id="product-availability">` obsahoval
  presne ten istý reťazec `id="product-availability"`, aký hľadal
  `LESONA_AVAILABILITY_RE` — regex sa zhodol s komentárom, nie s testovaným
  `<span>` nižšie (rovnaký jav postihol aj rozpísaný `<dt>Dostupnosť</dt>
  <dd><span class="in-stock|out-of-stock">` v `rappa-*.html` komentári a
  `<div class=product-detail-stock>` v `rosler-*.html` komentári). Fix:
  komentáre k fixtúram OPISUJÚ markup slovami alebo s pomlčkou/tromi
  bodkami rozbitou syntaxou (`id="product-…"` namiesto `id="product-
  availability"`), NIKDY necitujú presnú reťazcovú podobu, akú extraktor
  hľadá. Test pri KAŽDEJ ďalšej per-domain fixtúre: over, že jej vlastný
  komentár neobsahuje literálny reťazec zhodný s regexom, ktorý má
  fixtúra testovať — najjednoduchšie priamym `node -e` behom extraktora
  proti danej fixtúre PRED spustením vitestu, presne ako sa to tu odhalilo.
- **`lesona.sk` (PrestaShop) je ĎALŠÍ dôkaz, že schema.org mikrodáta VEDIA
  KLAMAŤ NAPRIEČ PLATFORMAMI, nielen na Shoptete (`odimon.sk`, issue 225).**
  Naživo overené na reálnom vypredanom produkte (slúchadlá 3M Peltor, id 58):
  `<link itemprop="availability" href="https://schema.org/InStock"/>` tvrdí
  dostupné, ale viditeľný `<span id="product-availability">` s ikonkou
  `product-unavailable` hovorí "Vypredané" a tlačidlo "Vložiť do košíka" je
  `disabled`. Táto appka `itemprop=` mikrodátovú formu (na rozdiel od
  `<script type="application/ld+json">`, ktorý číta `fromJsonLd`) VÔBEC
  neparsuje — preto sa NEROZŠIROVAL parser o jej čítanie, len sa pridalo
  `VISIBLE_AVAILABILITY_RULES` pravidlo čítajúce výhradne viditeľný prvok.
  Test na KAŽDÚ ďalšiu doménu s `itemprop="availability"` mikrodátami:
  NIKDY sa neberú ako posledné slovo bez porovnania s viditeľným stavom pri
  produkte — mikrodáta klamú nezávisle od platformy (Shoptet aj PrestaShop
  overené), pravdepodobne to platí širšie.
- **`rappa.cz`** (issue 307): `<dt>Dostupnosť</dt><dd><span class="in-stock|
  out-of-stock">…</span></dd>` v tabuľke parametrov, jediný výskyt na
  stránke, obe polarity naživo overené. Rozhoduje TRIEDA, nikdy text (text
  nesie aj počet kusov, "skladom (50 a viac ks)").
- **`rosler.sk`** (issue 307): `<div class=product-detail-stock>…</div>`
  (bez úvodzoviek v reálnom markupe), odlišná trieda od karuselu
  (`product-thumb-stock`). Text ide cez existujúci `availabilityFromText`.
  Naživo overené texty: "Skladom N ks" (available) a "Do 14 dní" (dodanie na
  objednávku — nie skladom teraz, correctně padá na `unknown`). Genuinný
  vypredaný text sa NENAŠIEL napriek prehľadaniu 20 uložených odkazov + 3
  kategórií — presne ako `wetland.sk` (issue 230): pravidlo sa NEHÁDA,
  žiadne vlastné mapovanie "Do N dní" → unavailable sa nepridalo.
- **`index.ts`'s `createApp(db, {...})` volanie MUSÍ reálne odovzdať KAŽDÝ
  voliteľný HTTP dep kľúč, na ktorý sa `http/app.ts` odvoláva — chýbajúci
  kľúč sa NEPREJAVÍ pri `tsc`/lint (`AppOptions`'s pole je `?:`, teda platne
  chýbajúce), len ticho spadne na fail-closed fallback.** Issue 319: `restock`
  kľúč v `createApp(...)` chýbal úplne (na rozdiel od `postaUncollected`/
  `orderReminder`/`nedostupne`/`orderMerge`/`dpd`, ktoré tam všetky sú),
  hoci `runRestockFn` (o pár riadkov vyššie, pre scheduler) má REÁLNE
  `shoptetAdminUser`/`shoptetAdminPassword` premenné správne zostavené.
  Dôsledok: manuálne "Spustiť teraz" (`POST /api/restock/run-now`) v
  produkcii VŽDY zlyhalo na prihlásení do Shoptetu (prázdne prihlasovacie
  údaje z `http/app.ts`'s fallbacku), zatiaľ čo naplánovaný nočný beh
  fungoval normálne — appka teda "z väčšiny funguje", takže sa to
  neprejavilo ako zjavná regresia. Nájdené AŽ živým dôkazom proti produkčnej
  `job_run`/`audit_events` tabuľke (job_run `failure` riadok s presne
  predpovedanou chybovou hláškou, tesne po ručnom "Spustiť teraz" kliku, s
  chýbajúcim zodpovedajúcim `audit_events` záznamom — HTTP handler
  `record()` sa volá LEN pri úspechu). **Test pri KAŽDEJ ĎALŠEJ novej
  automatizácii pridávajúcej svoj vlastný voliteľný dep do `AppOptions`
  (`http/app.ts`):** over PRIAMO, že `index.ts`'s `createApp(db, {...})`
  volanie ten kľúč SKUTOČNE odovzdáva — `grep -n "options\." apps/api/src/
  http/app.ts` (čo trasa POTREBUJE) vs. `createApp(db, {` blok v `index.ts`
  (čo REÁLNE dostáva) sa musia zhodovať. `index.ts` beží celý na
  module-top-level (migrácia + `serve()`), takže sa nedá bezpečne
  importovať v teste — regresný test preto overuje ZDROJOVÝ TEXT staticky
  (`apps/api/src/index-wiring.test.ts`), regexom na skutočné premenné, nie
  len na prítomnosť reťazca s menom kľúča.
- **Celý beh (~2160 odkazov, sériový, `PER_HOST_DELAY_MS` medzi rovnakým
  hostom) trvá reálne ~72 minút** (zmerané z `job_run.started_at`/
  `finished_at`, viacero po sebe idúcich nočných behov). Post-deploy
  overenie zmeny v parseri preto NEČAKAJ na jeden krátky `curl`/API test —
  ručné "Spustiť teraz" treba naozaj počkať celé (foreground, nie
  background — subagent by inak zomrel), alebo overiť užšie priamo cez
  `docker compose exec postgres psql` dopyt na `supplier_stock` po
  konkrétnej doméne PO dokončení behu (`SELECT status FROM job_run WHERE
  id=...`).
- **Snímka `supplier_stock` PRED čerstvým plným behom PODHODNOCUJE skutočnú
  "unknown" populáciu — `MAX_AGE_HOURS=20` znamená, že rad riadkov môže byť
  dni staré medzi dvomi plnými behmi.** Issue 332: prvá diagnostika (10.8.)
  napočítala 434 `unknown` riadkov naprieč 28 doménami; ČERSTVÝ plný beh
  spustený PRI OVEROVANÍ TEJTO ZMENY (11.8., ~72 min, `job_run` `success`)
  ich odhalil 811, vrátane domén, ktoré tento ticket vôbec nemenil
  (`wetland.sk` 6→184, `tthunt.sk` 1→90) — nie regresia, len presnejší,
  ČERSTVÝ obraz skutočnej populácie. Test pri KAŽDOM ĎALŠOM "koľko riadkov
  padá na unknown" meraní PRED písaním kódu (ako táto sekcia žiada vyššie):
  ak od posledného PLNÉHO behu ubehlo viac než pár hodín, počítaj s tým, že
  reálne číslo bude VYŠŠIE, než ukáže okamžitá snímka — spusti čerstvý beh
  (alebo aspoň skontroluj `job_run.finished_at` poslednej úspešnej), než sa
  z tabuľkového dopytu vyvodí "toto je celý rozsah problému".
- **Issue 332: po issue 330's fail-closed zmene je populácia domén bez
  pravidla VÄČŠIA, než ukázala pôvodná diagnostika (10.8.: 9/36) — naživo
  premerané 11.8. proti produkcii: 28 domén, 434 riadkov.** Pridané tri nové
  domény, KAŽDÁ so živo overeným dôvodom, prečo sa dá spoľahlivo prečítať:
  `hunting24.cz`/`chocolenka.cz` (rovnaká Shoptet šablóna ako issue 227/307 —
  len pridanie hosta do existujúceho `shoptetLabelAvailability`) a
  `vreckovynoz.sk` (nová vlastná trieda `<p
  class=product-detail__availability>`, bez úvodzoviek v markupe, rovnaký
  jav ako `rosler.sk`). Doména kóduje diakritiku ako číselné HTML entity
  inde na stránke (naživo overené), preto `decodeNumericEntities`
  defenzívne, presne ako `rosler.sk`.
- **`shoptetLabelAvailability`'s pôvodný regex predpokladal, že
  `data-testid="labelAvailability"` `<span>` NIKDY nenesie vnorený ĎALŠÍ
  `<span>` — `chocolenka.cz` (issue 332) to porušuje.** Táto doména obaľuje
  text label-u vlastným vnoreným tooltip `<span title="…dodacia
  poznámka…">Skladem</span>` (hover s dodacou lehotou). Pôvodný `[\s\S]*?`
  capture sa zastavil na PRVOM `</span>` (tomto vnorenom), takže vrátený
  text niesol nezošmiznutý HTML fragment vrátane celej `title=` hodnoty —
  fungovalo to doteraz len náhodou (slovo "Skladem" bolo súčasťou textu a
  tooltip neniesol žiadne kolízne `OUT_KEYWORDS` slovo). Fix: `title=`/`alt=`
  atribúty sa stripujú PRED stripom tagov, nie po ňom — hodnota vie niesť
  vlastný `<br />` vnútri úvodzoviek, ktorý by jednoduchý `<[^>]+>` strip
  inak rozdelil na dve časti uprostred atribútu. Test pri KAŽDEJ ĎALŠEJ
  doméne pridanej do `shoptetLabelAvailability`'s zoznamu: over naživo, či
  `data-testid="labelAvailability"` `<span>` obaľuje ešte niečo iné než holý
  text — Shoptet šablóny sa medzi zákazníkmi líšia aj v tomto.
- **Rovnaká Shoptet trieda `class="availability-label"` existuje aj na
  NOVŠEJ šablóne verzii (werra.cz/soxland.sk/citrade.cz, issue 332), ale BEZ
  `data-testid="labelAvailability"` vôbec — tá šablóna ukazuje len
  `numberAvailabilityAmount` (počet kusov PRI KAŽDEJ veľkosti v selecte
  zvlášť), žiadny jeden súhrnný text pre "aktuálne zvolenú" veľkosť.**
  Pridanie týchto troch domén do `shoptetLabelAvailability`'s zoznamu by
  nezmenilo nič (extraktor by vždy vrátil `null`) — ZÁMERNE vynechané,
  overené naživo `grep`om testid zoznamu celej stránky, nielen chýbajúcou
  zhodou na jednej vzorke. Test pri KAŽDEJ ĎALŠEJ Shoptet doméne: over, že
  `data-testid="labelAvailability"` v stránke SKUTOČNE existuje (nielen
  trieda `availability-label`) predtým, než sa pridá do zoznamu.
- **Issue 332 ZÁMERNE nevyriešilo viacero ďalších veľkých domén — každá s
  vlastným naživo overeným dôvodom, žiadny dohad:** `tatragoat.sk` (22
  neznámych) je momentálne celá v "Režim údržby" (HTTP 503,
  `retry-after: 3600`) — nedá sa postaviť pravidlo na stránke, ktorá sa
  nedá stiahnuť. `lovuzdar.cz` (21) aj `huntingland.sk` (8) majú hlavný
  produkt BEZ vlastného static dostupnostného prvku — u `huntingland.sk`
  (PrestaShop) je `<span id="availability_value">` PRÁZDNY (dopĺňa sa AJAXom
  po JS) a JEDINÉ nájdené `class="availability"` výskyty patria karuselu
  "Súvisiace"/"Kúpené spolu" ĎALEKO za hlavným produktom; u `lovuzdar.cz`
  všetkých 7 nájdených "Skladem" výskytov patrí grid-u podobných produktov,
  hlavná produktová oblasť nemá žiadny stock indikátor vôbec.
  `b2b.orbis-textil.de` (11) vyžaduje prihlásenie (naživo overené: redirect
  na `cl=account`). `betalov.sk` (11) nemá ŽIADEN viditeľný dostupnostný
  text v static HTML — jediný signál je GA `dataLayer` JS premenná
  (`is_item_in_stock`), presne ten typ strojového údaja bez viditeľného
  sprievodcu, čomu sa má tento ticket vyhnúť. `termovel.sk` (4) má jediný
  kandidát (`deliveryTime`) v `parameter-dependent no-display` obaľovači
  (JS-riadený, rovnaký jav ako `luko.cz`). `grube.de` (4) je JS SPA — static
  HTML po presmerovaní je prázdne/500. `b2b.outhunt.eu` (2) má jediný
  nájdený signál vnorený v app-state JSON (`"stockStatus":"in_stock"`), bez
  oddeleného viditeľného textu na krížovú kontrolu.
- **"Prepnuté produkty" (história prepnutí, `restock_event`) bola DOTERAZ
  jediná z troch tabuliek na tejto obrazovke bez akéhokoľvek odkazu na náš
  produkt** — dostala ho od issue 329 rovnakým LEFT JOIN vzorom ako
  `allRestockCandidates`'s `ourUrl`, priama adresa z feedu
  (`.claude/rules/shop-feed.md`), NIKDY fallback na vyhľadávanie
  (`shopLinks.ts`'s `feedOnlyProductLink`, na rozdiel od `ourProductLink`
  používaného v "Pripravené na prepnutie" vyššie). Pri ĎALŠOM "chcem odkaz
  aj tu" požiadavke na túto obrazovku najprv skontroluj, ktorá z troch
  tabuliek (rozpory / prepnuté / čakajúce) ho ešte nemá, namiesto
  predpokladu že všetky tri sú rovnaké.
  `restock_event` je plochá tabuľka BEZ FK na `variant`/`product`
  (`schema-restock.ts`) — e2e fixtúra preň (`e2e-fixtures-restock-events.ts`)
  teda nepotrebuje seedovať ani jedno z nich, len samotné udalosti (+
  zodpovedajúci `shop_product_url` riadok pre prípad S odkazom).
- **Vitest `screen.getByRole(..., {name})` bez `within(riadok)` sa rozbije
  hneď, ako pribudne DRUHÝ riadok s ROVNAKÝM prístupným menom** — issue 329
  pridalo druhý `restock-event-*` riadok do `RestockSection.test.tsx`'s
  `STATUS.events` fixtúry (kvôli "chýbajúca adresa" prípadu) a existujúci
  `screen.getByRole("link", {name: "skladom"})` (dovtedy jediný takýto
  odkaz na stránke) spadol na "found multiple elements", lebo oba riadky
  zdieľajú `supplierAvailabilityText: "skladom"`. Fix: `within(riadok)
  .getByRole(...)`, presne rovnaký princíp ako existujúce Playwright
  substring-kolízie (`.claude/rules/testing.md`), len vo vitest/RTL tvare.
  Test pri KAŽDOM ďalšom pridaní DRUHÉHO riadku do JUŽ existujúcej
  jedno-riadkovej vitest fixtúry: `grep` existujúce `screen.getByRole`/
  `screen.getByText` volania v tom istom test súbore — nesporí sa nejaké o
  text, ktorý bude po zmene zdieľaný viacerými riadkami?
- **Split (per-veľkosť) linky sa do kontroly dostupnosti zapájajú ČÍTANÍM
  `pairing_variant_link` PRIAMO, nie cez `products.internalNote` (issue 423).**
  Split produkt (`pairing_decision.status='split'`) nemá produktovú
  `internalNote` linku — jeho linky žijú per veľkosť. `collectSupplierLinks`
  (`run.ts`) preto navyše pozbiera split-riadené `pairing_variant_link.url`
  (gate `status='split'`, rovnaká `extractSupplierLink` normalizácia +
  vylúčenie vlastného e-shopu ako produktové linky). Každá split linka je
  JEDNA URL na JEDNU veľkosť (jednoveľkostná stránka), takže sa scrapne ako
  BLANKET (`size_label=''`) — `collectOurSizesByLink` (per-produkt
  `internalNote` grouping) ju zámerne NEZAHRNIE, takže sa nikdy neskúša ako
  viac-veľkostná stránka.
- **`restock/queries.ts`'s efektívna linka je od issue 423 `coalesce(CASE WHEN
  decision.status='split' THEN per-veľkosť link END, produktová linka)`.**
  Split variant sa tak spáruje na svoj BLANKET `supplier_stock` riadok cez
  existujúcu `size_label=''` vetvu OR-u. **Pasca poradia JOIN-ov:** dva nové
  LEFT JOINy (`pairing_variant_link` na `variant.code`, `pairing_decision` na
  `product.key`) MUSIA byť v reťazi PRED `supplierStock` innerJoinom — jeho ON
  klauzula referencuje `link` (coalesce nad týmito dvoma tabuľkami), a Postgres
  vyžaduje, aby referencovaná tabuľka bola v JOIN zozname skôr. Non-split
  variant: `coalesce` padne na produktovú linku → NULOVÁ zmena existujúceho
  správania (overené restock-run regresiou). Dormantná per-veľkosť linka
  (produkt nerozdelený) sa ignoruje — `status != 'split'` → produktová linka.
- **Split-governed predikát (`pairing_variant_link existuje A
  pairing_decision.status='split'`) sa aplikuje KONZISTENTNE na 4 miestach
  (issue 423):** `select-variant-links.ts` (writeback vyberie), `select-
  changes.ts` (writeback vylúči z produktovej cesty), `collectSupplierLinks`
  (scrape), `restock/queries.ts` (efektívna linka). Dormantná per-veľkosť
  linka (link nastavený v paneli, ale "✓ Hotovo" nekliknuté, alebo produkt
  vrátený z rozdelenia) sa VŠADE ignoruje — jej efektívna linka je produktová.
  Pri KAŽDEJ ďalšej zmene split logiky over všetky štyri miesta naraz.
- **`tthunt.sk` (PrestaShop 1.7/8, issue 556) — TÁ ISTÁ šablóna ako wetland.sk,
  znovupoužíva `wetlandVisibleAvailability` + `wetlandSizeList` + wetland
  `CombinationEnumerator` bez nového parsera.** `<div id="product-details"
  data-product="…">` nesie `quantity` + `attributes`; pole `availability` je
  KONŠTANTNE „available" pri `allow_oosp:1` (skladom aj vypredané) — NIKDY sa
  nečíta, rozhoduje `quantity` (`≥1` available, `≤0` unavailable) + krížová
  kontrola JSON-LD (`parsePage`). `<select name="group[4]">` nesie všetky
  veľkosti a `action=refresh` PLAIN GET (`?ajax=1&action=refresh&id_product=<id>&
  group[N]=<id_attribute>&quantity_wanted=1`) FUNGUJE aj na tthunt (naživo overené
  2026-09-18) → per-veľkosť enumerácia rovnako ako wetland fáza 2 (#552). Číslo
  skupiny N sa berie z `name="group[N]"` (na tthunt vzorke to bolo `group[4]`,
  nie natvrdo 1). Enumeračná `action=refresh` odpoveď NEMÁ JSON-LD → per-veľkosť
  quantity je primárny signál. Jednoveľkostný produkt (bez `attributes`/selectu,
  napr. puzdro 1388) → plošná VISIBLE cesta. Charset UTF-8.
- **`grube.de`/`grube.sk` (vlastná platforma Grube, issue 557) — dostupnosť
  VÝHRADNE z JSON-LD `Product.offers`, nikdy z viditeľného textu.** `offers` je
  buď jeden `Offer`, alebo `AggregateOffer.offers[]` (VŠETKY veľkosti/farby v
  jednom GET). Per ponuka: veľkosť = token za „Größe" v `name` (napr. „Farbe
  grün-orange. Größe 3XL." → „3XL"), `available = availability InStock A
  inventoryLevel.value ≥ 1` (BackOrder/SoldOut/inv 0 → unavailable). `grubeOffers`
  (`availability-domain-rules.ts`) je JSON-LD parser, `grubeSizeList` (`parse.ts`,
  SIZE) dedupuje podľa veľkosti cez `mergeSizeAvailability` — tá istá veľkosť vo
  VIACERÝCH FARBÁCH so zhodnou dostupnosťou = jedna položka, s ROZPORNOU
  (jedna farba skladom, druhá vypredaná) = ZAHODÍ (fail-closed; náš variant
  nenesie farbu). Jeden Offer bez „Größe" (jednoveľkostný, napr. nôž) → blanket
  cez `grubeVisibleAvailability` (VISIBLE); viac ponúk na blanket ceste → unknown
  (nikdy dohad z prvej ponuky). Pasca: text „auf Lager" je šablónový šum (desiatky
  výskytov aj na vypredanej stránke) — nikdy sa nečíta. Poznámka: `read`/`enumerate`
  signatúry sú `(html)` bez `url`, takže sku↔`#itemId` sanity-check pri jednom
  Offeri sa NEROBÍ (pri jedinej ponuke redundantný) — vedomé, bez API churnu.
- **`pyra.eu` (+ `vo.pyra.eu`, WooCommerce/XStore, issue 559) — token skladu v
  triede elementu `post-<postid>`, ukotvený na `postid-<id>` z `<body class>`.**
  `pyraVisibleAvailability` (VISIBLE): `postid-(\d+)` z body → element s triedou
  `post-<id>` → token `instock`/`outofstock`/`onbackorder`; krížová kontrola
  JSON-LD (`parsePage`, rozpor → unknown). Pasca: `<p class="stock in-stock">Na
  sklade</p>` patrí BLOKU súvisiacich produktov (na vypredanej stránke 10×, na
  skladovej 6×) — NIKDY sa nečíta; rovnako sa nesmie čítať `post-<iné id>`
  súvisiacich (na vypredanej stránke 8 súvisiacich `instock`). Ukotvenie na
  `postId` z body je to, čo odlíši hlavný produkt. NIKDY nevracia `null` (pyra MÁ
  JSON-LD) — chýbajúci postid/prvok/token → `unknown` (fail-closed, nikdy dôvera
  samotnému JSON-LD). `vo.pyra.eu` pokryté sufix matchom hosta „pyra.eu".
- **Shoptet VIACVARIANTOVÁ stránka (issue 558, `shoptet-multivariant.ts`) —
  generické per-veľkosť pravidlo, hosty `luko.cz` + `soxland.sk` (issue 566).**
  Jednovariantová Shoptet stránka má súhrnný `data-testid="labelAvailability"`
  (TEXT rule `shoptetLabelAvailability`); VIACVARIANTOVÁ ho VÔBEC nemá —
  dostupnosť KAŽDEJ kombinácie je v skrytom
  `<span class="parameter-dependent no-display <kľúč>">`.
  `<kľúč>` = postupnosť párov `<paramId>-<valueId>` zľava (napr. `22-181-4-3-5-8`
  = délka(22)=181, barva(4)=3, velikost(5)=8) — VEĽKOSTNÝ pár je ten s
  `data-parameter-id` veľkostného `<select data-parameter-name>`, ktorého názov
  OBSAHUJE veľkostný výraz (issue 566, viď nižšie).
  Dedup podľa veľkosti (rôzne farby/dĺžky rovnakej veľkosti → zhoda = jedna,
  rozpor = zahodí, fail-closed). Jednovariant ostáva na TEXT rule; keď má host
  SIZE pravidlo a MÁME jeho veľkosti, starý plošný `''` riadok už NIE JE čerstvý
  (`isLinkFresh`, samoopravné z #551 — luko sa prescrapuje na per-veľkosť).
- **KRITICKÉ (luko.cz, issue 558, živý nález 2026-09-18): `numberAvailabilityAmount`
  „(N ks)" NIE JE spoľahlivý signál dostupnosti — vypredaný variant môže naďalej
  ukazovať kladné číslo.** Produkt 102131, veľkosť 47 (valueId 74): label
  „Vyprodáno" (#cb0000), ALE „(3 ks)". Preto rozhoduje LABEL ako HARD-NEGATIVE
  (`availabilityFromText`: „Vyprodáno"/„Nedostupné" → unavailable AJ pri kladnom
  čísle); až potom `(N ks) ≥ 1` → available / `0` → unavailable; ak číslo chýba
  (zubicek.cz), rozhodne samotný label. Dizajn (#555 návrh) pôvodne predpokladal
  číslo ako primárny signál („odolný voči konštantnému odznaku") — živé dáta ukázali
  opak (odznak NIE JE konštantný, číslo môže byť zastarané). Test pri KAŽDEJ ďalšej
  Shoptet doméne s `numberAvailabilityAmount`: over polaritu labelu naživo, nespoliehaj
  sa len na číslo.
- **`zubicek.cz` (issue 558) ZÁMERNE nepridané do SIZE_AVAILABILITY_RULES — žiadny
  živo overený vypredaný protipól.** zubicek je tá istá Shoptet šablóna ako luko
  (rovnaké `availability-label` #009901/#cb0000), ale BEZ `numberAvailabilityAmount`
  (len farba/text labelu). Preskúmaných VŠETKÝCH 126 rôznych zubicek produktov z DB
  (2026-09-18) — ANI JEDEN nemal vypredaný variant (`#cb0000`/`Vyprodáno`/`Nedostupné`
  = 0); väčšina zubicek variantných parametrov nie je „Velikost" (Délka/Varianta/
  Motiv/Barevná varianta/Srst). Podľa disciplíny issue 230 („bez overeného protipólu
  pravidlo nepridávaj, nie dohad podľa analógie s inou doménou") zubicek ostáva
  TEXT-only (jednovariant), viacvariant `unknown`. `shoptet-multivariant.ts` je
  generické — zubicek (alebo ďalšia Shoptet doména) sa pridá zápisom hosta v
  `parse.ts` hneď, ako sa nájde živý vypredaný variant na overenie polarity.
- **`findSizeParam` (`shoptet-multivariant.ts`) berie veľkostný `<select>` podľa
  OBSAHU názvu, nie presnej zhody (issue 566).** soxland.sk pomenúva parameter
  „Veľkosť PONOŽKY" (normalizované `velkostponozky`) — presná zhoda
  „Velikost"/„Veľkosť" (pôvodné #558) ju nenašla → všetkých ~53 riadkov soxland
  ostávalo `unknown`. Teraz `isSizeParamName(normalized)` = obsahuje niektorý zo
  `SIZE_NAME_TERMS` (`velikost`|`velkost`|`size` — „veľkosť" po odstránení
  diakritiky = `velkost`) A neobsahuje žiadny z `NON_SIZE_NAME_TERMS`
  (`balenia`/`balenie`/`baleni` = veľkosť multipacku, nie kusu). „Optické
  zvětšení" (hunting24.cz, normalizované `optickezvetseni`) veľkostný výraz
  VÔBEC neobsahuje → neberie sa už samotnou obsahovou zhodou (negatívny fixture
  `hunting24-nv007-opticke-zvetseni.html`, ktorý MÁ vlastné `parameter-dependent`
  spany — dôkaz, že sa cudzí parameter nevezme ani keď stránka varianty má).
  `soxland.sk` je zapnutý v `SIZE_AVAILABILITY_RULES` — polarita overená naživo
  2026-09-18: `dr-hunter-funkcne-celorocne-termo-ponozky-odlahcene-zelene`
  má 37-38/39-41 „Momentálne nedostupné" (unavailable) a 42-44/45-47/48-49
  „Skladom" (available); `dr-hunter-tenke-letne-ponozky-zelene` má všetkých 5
  „Skladom". Ďalšia Shoptet doména s inak pomenovaným veľkostným parametrom
  prejde bez zásahu (shared-benefit) — pridá sa len zápisom hosta po overení
  polarity (disciplína issue 230).
- **POZOR: soxland.sk (a novšia Shoptet šablóna) dáva do hodnoty atribútu
  `class` NEWLINE — `class="parameter-dependent\n no-display 5-355"`.** Kód to
  zvláda (`[^"]*` v regexe matchuje aj newline, `split(/\s+/)` rozbije kľúč), ALE
  line-based `grep 'parameter-dependent no-display'` na surovom HTML nájde 0 —
  pri manuálnom skenovaní/diagnostike stránky najprv `tr '\n\t' '  '` (splošti),
  inak to vyzerá, akoby stránka varianty nemala. Živo overené issue 566.
- **Slovník názvu VEĽKOSTNÉHO parametra je od issue 556 (zvyšok) JEDEN, v
  `availability-primitives.ts` — `SIZE_NAME_TERMS`/`NON_SIZE_NAME_TERMS`/
  `isSizeParamName(normalized)` — a používajú ho OBE strany parsera.** Predtým
  žil len v `shoptet-multivariant.ts` (Shoptet `findSizeParam`, issue 566), kým
  PrestaShop/wetland strana (`isWetlandSizeGroup`, `availability-domain-rules.ts`)
  mala vlastnú, UŽŠIU podmienku `startsWith("velkost"/"velikost")` — tá
  NEROZPOZNALA tthunt skupinu „Konfekčná veľkosť" (normalizované
  `konfekcnavelkost` OBSAHUJE `velkost`, ale nezačína ním), takže per-veľkosť
  čítač vrátil prázdno a nočný beh zapísal N riadkov `unknown|none` (PROD 18. 9.
  2026: 28 odkazov so všetkými riadkami `none`, väčšina tento prípad). Teraz obe
  strany volajú `isSizeParamName` (OBSAHOVÁ zhoda + negatívny zoznam `baleni`):
  konzumenti sú `findSizeParam` (Shoptet, normalizuje `normalizeParamName`) a
  `isWetlandSizeGroup` (PrestaShop/wetland/tthunt, normalizuje
  `normalizeAttributeGroup` — obe funkcie robia rovnaké NFD + strip). Farebné
  skupiny (issue 551 vylúčenie) aj „Veľkosť balenia"/„Optické zvětšení" ostávajú
  vylúčené na oboch stranách. `run.ts` sa NEZMENIL — návrh zámerne zamietol
  plošný fallback z prázdnej enumerácie (`run.ts:376`): `unknown` riadky sú
  fail-closed a ostávajú, aby sa nezaviedlo falošné „Skladom" pri viacveľkostnom
  produkte (chyba z issue 551). Shared-benefit: každý ďalší host s prefixovaným
  názvom veľkosti (Shoptet aj PrestaShop) prejde bez zásahu. Fixtúra:
  `tthunt-konfekcna-ridge-pro-4104-1322.html` (RED test v `parse-issue556.test.ts`).
- **Párový náš štítok vs jednotlivé čísla dodávateľa — `foldMultiTokenSizeAvailability`
  (`parse.ts`, vedľa `matchSizeLabel`, issue 558 zvyšok).** luko.cz predáva košele po
  JEDNOM čísle goliera (`38,39,…,54`), kým NÁŠ `size_label` je PÁROVÝ (`39-40`, `47/48`,
  `51/52`). `matchSizeLabel` vyžaduje ROVNAKÝ počet tokenov, takže párový štítok priamu
  zhodu nikdy nenašiel → 192 variantov `unknown`. Fold: keď priama zhoda zlyhá a náš
  štítok má >1 token, rozloží ho na tokeny, KAŽDÝ vyhľadá v zozname (znova cez
  `matchSizeLabel`, tá istá tolerancia) a ZLOŽÍ dostupnosť — **všetky available →
  available, všetky unavailable → unavailable, čokoľvek CHÝBA alebo je ZMIEŠANÉ →
  unknown** (fail-closed, rovnaká disciplína ako `mergeSizeAvailability`; nikdy sa
  nepovie `available` na neúplnom/rozpornom páre, napr. `49-50` keď dodávateľ 50
  nepredáva). Jednotokenový štítok → `null` (rieši ho `matchSizeLabel`). Shared-benefit:
  každý dodávateľ predávajúci jednotlivé čísla, kým my držíme rozsahy (košele, ponožky).
- **Host so SIZE pravidlom NIKDY nevyrába plošný `''` riadok, keď držíme >1 veľkosť —
  `buildSizeStockRows` (`run.ts`, issue 558 zvyšok).** Jednovariantová „Velikost" stránka
  (napr. luko `damska-halenka-…-162214`, jediná možnosť) → `parseSizeAvailability` `null`
  → predtým `else` vetva zapísala plošný riadok `''|available|skladem`, ktorý cez
  `size_label=''` JOIN (`restock/queries.ts`) prekryl VŠETKÝCH 9 našich veľkostí = 9
  falošných kandidátov. Riešenie je ROVNAKÝ over-match guard ako issue 551 pre wetland,
  len pre null-vetvu: keď `sizeList === null` A host má SIZE pravidlo
  (`hasSizeAvailabilityRule`) A `ourSizes.length > 1`, builder zapíše per-veľkosť
  `unknown` riadky NAMIESTO plošného (`unknown` nikdy neprepne — kandidát vyžaduje
  `available`). Host BEZ SIZE pravidla (Ballistol) alebo ≤1 naša veľkosť → plošný riadok
  ako doteraz. Row-logika je vyčlenená do ČISTEJ exportovanej `buildSizeStockRows`
  (testuje sa bez DB — `run.ts` nemá vlastný test).
- **`isDue` pasca: ručný „Spustiť teraz" PO lokálnej polnoci potlačí nočný beh
  toho dňa (issue 561, nález 19. 9. 2026).** `scheduler.ts`'s `isDue`
  periodizuje `daily` job podľa LOKÁLNEHO dňa (Europe/Bratislava). Ručný
  `run-now` zapisuje ten istý `job_name` ako naplánovaný beh, takže ručné
  spustenie napr. o 01:18 lokálne (= 23:18 UTC predošlého dňa) spadne do
  ROVNAKÉHO lokálneho dňa ako slot 04:20 → plánovač nočný beh vynechá. Pri
  overovaní na PROD spúšťaj ručné behy PRED polnocou, alebo počítaj s tým, že
  nočný beh v ten deň vypadne. Nie je to chyba plánovača.
- **Predfilter enumerácie na naše veľkosti (issue 561, `selectEnumerationTargets`
  v `parse.ts`).** Enumerácia (#552) sťahovala KAŽDÚ veľkosť z dodávateľovho
  `<select>`u. Meranie nočného behu 20. 9. 2026 (`job_run.detail.hostStats`):
  celý beh 122 min (nad stropom 2 h); wetland.sk 1752 req / **1440 enum (82 %)**
  / 53,6 min; tthunt.sk 360 / 265 / 9,9 min; trigona.sk 176 req / 47 min
  (pomalý host ~16 s/req); huntingshop.eu 528 / 19 min. `selectEnumerationTargets`
  ponechá cieľ len ak sa `matchSizeLabel(ourSize,[label])` trafí pre NIEKTORÚ
  našu veľkosť ALEBO pre NIEKTORÝ token viactokenovej našej veľkosti (rovnaké
  `sizeTokens` delenie ako `foldMultiTokenSizeAvailability` — **párový štítok
  „39-40" MUSÍ ponechať ciele „39" AJ „40"**, inak fold vráti `unknown`). Žiadna
  zhoda → ponechá VŠETKY ciele (fail-open na SŤAHOVANIE, nie na správnosť —
  riadky sa aj tak zapíšu cez `matchSizeLabel`). Správnosť riadkov pre naše
  veľkosti sa NEMENÍ; klesá len počet requestov. `hostStats` účtuje aj
  `enumerationSkipped` (schema-kompatibilné, UI strippuje neznáme kľúče).
- **Restock beží REŤAZENÝ za supplier-stock, nie o pevný čas (issue 561).**
  Od #552 (enumerácia) trvá celý supplier-stock beh > 2 h, takže pevný slot
  restocku 04:50 (30 min po štarte 04:20) bežal nad dátami zo VČERA (prepnutie
  Vypredané → Skladom prišlo ~24 h neskoro). `supplierStockJob(run, afterRun?)`
  po ÚSPECHU zavolá `afterRun`; `index.ts` cez `buildRestockAfterSupplierStock`
  spustí restock cez EXISTUJÚCI `startRunNow` (neblokujúci `pg_try_advisory_lock`,
  vlastný `job_run` riadok, `trigger: "after-supplier-stock"`). Reťaz MUSÍ volať
  `runRestockLocked` (odomknutý variant), nie `runRestock` — `startRunNow` už
  drží zámok 787_878_008, `runRestock` by si ho vzal znova a uviazol. Naplánovaný
  `restockJob` 04:50 OSTÁVA ako fallback (idempotentný, prepne aspoň podľa
  48 h platných potvrdení pri zlyhaní supplier-stocku). Pri zlyhaní supplier-stocku
  sa reťaz NESPUSTÍ (afterRun sa nezavolá); chyba v afterRun sa loguje, nikdy
  nezhodí supplier-stock beh. Brána `decideRestockRun` (`enabled` + chýbajúce
  Shoptet údaje) je JEDNA logika pre naplánovaný aj reťazený restock.
  **Reťaz posiela do `startRunNow` vlastný `new Date()`, NIE tick-ové `now`
  supplier-stocku (issue 561, Nález 2, PROD 21. 9. 2026).**
  `buildRestockAfterSupplierStock` ZÁMERNE ignoruje `now` supplier-stocku
  (jeho ŠTART, na PROD ~2 h pred dobehnutím) a berie `new Date()` — svoj
  skutočný čas štartu. `startRunNow` tento čas zapíše ako `job_run.started_at`
  reťazeného restocku (`run-now.ts` `.values({ startedAt: now })`) A odovzdá ho
  `run(now)`. S tick-ovým `now` supplier-stocku vyzeral reťazený restock ako
  falošný ~2-hodinový beh (started_at 02:20:52 = štart supplier-stocku namiesto
  ~04:17) → zlý „Posledný beh" čas v UI + hláška „Beh už prebieha (spustený o
  …)" by ukázala 02:20. Regresia: `restock-chained.integration.test.ts`
  asertuje `started_at` reťaze > tick-ové `now`.
- **Meranie nočného behu 21. 9. 2026 (prvý beh s predfiltrom + reťazením,
  0.3.0-dev.338, issue 561).** Celý supplier-stock beh **117 min** (02:20 →
  04:17 UTC; predtým 20. 9. bez predfiltra 122 min). wetland.sk **1594 req /
  1282 enum / 163 skipped / 47,9 min** (20. 9.: 1752 / 1440 / – / 53,6 min);
  tthunt.sk 335 / 240 / 25 / 9,1 min. **Predfilter ušetril ~10 % (188
  preskočených enum requestov), nie odhadovaných −500–700** — pri väčšine
  wetland produktov máme takmer všetky dodávateľove veľkosti (select sedí s
  našimi), takže sa málo dá vynechať; počty available/unavailable/unknown ±2
  (riadky pre naše veľkosti nezmenené). Reťazený restock bežal HNEĎ po
  dobehnutí supplier-stocku (`trigger: "after-supplier-stock"`, finished
  04:17:27) + fallback 02:50 — obe `nothing_to_do`. Beh ostáva ~2 h (dominuje
  sériový počet requestov ~4200 × ~1,6 s); ďalšie skracovanie (paralelizácia
  hostov = zamietnutý Prístup 3) sa nerobí bez požiadavky majiteľa.
- **`huntingshop.eu` (Nette, issue 585) — per-veľkosť z DVOCH výberov na stránke,
  ukotvených na id prvkov (`huntingshop-sizes.ts`, `SIZE_AVAILABILITY_RULES`).**
  Výber formulára „Kúpiť" (`<select id="frm-addToCart-form-variant_id">`) nesie LEN
  veľkosti, ktoré sa dajú kúpiť = skladom; výber formulára „Strážny pes"
  (`frm-watchDogForm-form-variantIds`) nesie VŠETKY veľkosti (aj vypredané) — NIKDY
  nie je dostupnosť. Veľkosť v Kúpiť → `available`, len v Strážnom psovi →
  `unavailable`, naša veľkosť mimo oboch → `unknown`. Formulár Kúpiť na stránke VÔBEC
  nie je (úplne vypredané, štítok „Nie je skladom") + Strážny pes s veľkosťami → všetky
  `unavailable`. Žiadny výber (jednoveľkostný olej 4796) → plošný riadok cez TEXT
  pravidlo `huntingshopDetailBadges` ako doteraz. **Štítok pri cene („Skladom viac ako
  3 kusy") sa pre viacveľkostný produkt NEČÍTA** — vykreslí sa rovnako pre každý
  `?variantId` (overené na nekúpiteľnej veľkosti 43 produktu 8954). PROD bug 2. 10.
  2026: bez tohto pravidla sa zapisoval len plošný riadok a restock prepínal 62780/43
  a /44 (Tracker BOA GTX), ktoré dodávateľ nemá; Štěpán ich ručne vypínal a nočný beh
  ich zapol znova. **Pasca:** id formulára Kúpiť je aj v inline JS
  (`getElementById(...)`) na KAŽDEJ stránke — regex ho preto hľadá len ako atribút
  otváracej `<select>`/`<form>` značky. **Nezrozumiteľná štruktúra = chybový riadok
  `ok=false`, nikdy plošné „skladom":** SIZE pravidlo má od issue 585 voliteľný
  `structureError` hák (`sizeStructureErrorFor`, `parse.ts`) — `run.ts` ho volá hneď
  po úspešnom stiahnutí a pri ne-`null` dôvode zapíše riadok rovnako ako zlyhaný
  fetch (`counts.failed`, `log.warn`). Huntingshop ho vracia pri: formulár Kúpiť BEZ
  výberu, hoci Strážny pes veľkosti má (zmenený markup); výber Kúpiť bez čitateľnej
  možnosti; veľkosť v Kúpiť, ktorú Strážny pes nepozná; viac formulárov/výberov naraz.
  Ďalšia doména s rovnakým rizikom „zmenený markup → ticho plošné available" dostane
  ten istý hák. Naživo overené ~50 produktov (2. 10. 2026): výber Kúpiť je vždy
  podmnožina Strážneho psa, aj posledná jediná veľkosť sa ukáže ako výber s jednou
  možnosťou (podprsenka 14140). Celá stránka ~0,9 MB, výbery sú pod `MAX_PAGE_BYTES`.
  Samooprava PROD: `isLinkFresh` (`hasSizeAvailabilityRule`) berie existujúce plošné
  huntingshop riadky ako NEčerstvé, takže prvý nočný beh po nasadení ich prepíše
  per-veľkosť riadkami bez zásahu do DB. **Code review issue 585 — dve ďalšie cesty
  k plošnému „skladom", ktoré platili pre KAŽDÚ size-rule doménu:** (1)
  `collectOurSizesByLink` (`run.ts`) kľúčoval naše veľkosti LEN podľa
  `internalNote`, kým `collectSupplierLinks` a `restock/queries.ts` používajú
  EFEKTÍVNY odkaz (override z Párovania/Vyhľadať) — produkt s odkazom len v
  `product_supplier_link_override` dostal `ourSizes=[]` → plošný riadok → restock
  párovanie cez `size_label=''` (na PROD 2. 10. 2026 4 také huntingshop produkty).
  Teraz `resolveEffectiveSupplierLink` aj tu — **všetky TRI miesta (zber odkazov,
  zber našich veľkostí, restock SQL) musia mať ten istý kľúč**. (2)
  `buildSizeStockRows`: stránka vymenúva ≥2 veľkosti, ale my pre odkaz nemáme
  žiadnu svoju (variant bez veľkosti, split odkaz) → plošný `unknown`, NIKDY
  štítok/JSON-LD stránky (ten hovorí o jednej predvolenej veľkosti). Navyše
  huntingshop: keď sa pod očakávaným id NENÁJDE ANI JEDEN z oboch výberov, ale
  výber s menom poľa veľkosti (`variant_id`/`variantIds[]`) na stránke je →
  `structureError` (premenované id inak vyzerá ako jednoveľkostný produkt a pri
  JEDNEJ našej veľkosti by prešiel štítok). Premenovaný LEN Strážny pes sa číta
  ako „len Kúpiť" (veľkosti v ňom `available`, ostatné naše `unknown`) — bezpečné,
  nie chyba. Zber odkazov aj našich veľkostí je od issue 585 v `links.ts`
  (vyčlenené z `run.ts`, ktorý narazil na `max-lines: 400`); oba čítajú
  override cez spoločné `loadOverrideMap`. PROD meranie 2. 10. 2026: split
  odkazy na size-rule doménach = 0; huntingshop odkazov nášho produktu BEZ
  veľkosti 159, z vzorky 32 má ~4 viacveľkostnú stránku → tie po nasadení
  prejdú z plošného „skladom" na plošný `unknown` (karta „neviem prečítať"). **„Pamäť ručného vypnutia"** (vylúčiť variant
  s predošlým `restock_event`) bola v návrhu, ale FINDING na tickete ukázal, že by
  zablokovala aj správne prepnutia (61264/L, 61513/S/3XL) — pozastavená do
  rozhodnutia majiteľa, NIE je implementovaná.

- **Od issue 598 (16. 11. 2026) štartuje supplier-stock o 01:00, nie 04:20, a naplánovaný
  restock fallback o 08:40, nie 04:50** — reťazený restock (`after-supplier-stock`) tak zapisuje
  do Shoptetu ~03:00, pred ranným blokom IP (04:05–08:15). Zmienky o 04:20/04:50 vyššie sú
  historické; aktuálne sloty drží `scheduler/jobs-morning-window.test.ts`.

- **Dva sklady (model 16. 12. 2026): restock zapína AJ vypína.** Pri `stock:<sklad
  dodávateľov>` zapne (1000) veľkosť, ktorú dodávateľ potvrdene má, a vypne (0,
  `restock/switch-off.ts`) veľkosť so skladom dodávateľov > 0, ktorú dodávateľ
  potvrdene nemá (≤ 48 h, bez ukončených). Strop 50 je spoločný pre zapnutie aj
  vypnutie, zapínanie má prednosť; počty nad strop sú vo výsledku behu
  (`overLimit`, `offOverLimit`). Pri jednom sklade iba
  zapína (0 by išla do predajne). Ručná značka (`manual_off_at`, tlačidlo
  „Dodávateľ nemá“ alebo pokles 1000 → 0 v sklade dodávateľov, ktorý nespravila
  appka) a rozhodnutie Párovania unavailable/discontinued (`noTerminalDecision`)
  majú prednosť: automatika ich nemení a pri „má“ obnoví kartu `velkost_vypnuta`
  (`raiseMarkedSupplierHasCards`, dedupKey `velkost-vypnuta:<kód>` alebo
  `produkt-nema:<produkt>`). Pri dvoch skladoch `findStockChanges` sleduje iba
  sklad dodávateľov; predaj a storno v predajni nie sú ručné vypnutie ani zapnutie.
