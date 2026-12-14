import { expect, test } from "@playwright/test";
import { odskrtniDodavatela, zbierajChybyKonzoly } from "./helpers-orders.js";

const E2E_HESLO = "e2e-test-heslo"; // účet existuje len v testovacej databáze

// #57: nové ľavé menu má "Na objednanie" ako záložku pod priečinkom Eshop,
// nie ako predvolenú (tá je "Sync zo Shoptetu") — `?tab=orders` ju vyberie
// priamo, bez potreby klikať cez sidebar v každom teste.

// issue 61: VLASTNÝ izolovaný účet (`scripts/e2e-setup.ts`'s komentár k
// `E2E_FILTRE_EMAIL` vysvetľuje dôvod aj poradie). Tento test je ZÁMERNE
// PRVÝ v súbore — overuje PÔVODNÉ seedované dáta skôr, než ich testy nižšie
// (zmena stavu, pridanie stavu do nastavenia, odškrtnutie "objednané")
// zmutujú. `scripts/e2e-setup.ts`: DODAVATEL-TEST-1 má 1 riadok v stave
// "caka_sa", "(bez dodávateľa)" má 1 riadok v predvolenom "objednane";
// ani jeden nie je odškrtnutý, teda oba sú nevybavené (issue 614).
const E2E_FILTRE_EMAIL = "e2e-filtre@forestshop.sk";

test("manažér filtruje podľa dodávateľa, vidí súhrn ostáva vybaviť a skryje vybavené riadky, ktoré ostanú skryté aj po obnovení stránky, konzola je čistá", async ({
  page,
}) => {
  const chyby = zbierajChybyKonzoly(page);

  await page.goto("/?tab=orders");
  await page.getByLabel("E-mail").fill(E2E_FILTRE_EMAIL);
  await page.getByLabel("Heslo").fill(E2E_HESLO);
  await page.getByRole("button", { name: "Prihlásiť sa" }).click();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();

  // issue 62: fixtúra pridala DODAVATEL-TEST-2 (2 riadky, `scripts/
  // e2e-setup.ts`'s "60055/10" súčtový pár) — celkový počet aj globálny
  // súhrn nižšie preto počítajú so 4 riadkami, nie s pôvodnými 2. issue 63:
  // fixtúra pridala ĎALŠIE 2 riadky BEZ dodávateľa ("60035/L"/"60035/M",
  // `orders-supplier-assign.spec.ts`'s fixtúra) — "(bez dodávateľa)" má preto
  // 3, nie 1, "Všetci" 6, nie 4. issue 121: pridala ĎALŠÍ 1 riadok BEZ
  // dodávateľa ("278", `scripts/e2e-setup.ts`'s komentár vysvetľuje prečo
  // TENTO produkt) — "(bez dodávateľa)" má preto 4, "Všetci" 7.
  // issue 176: fixtúra pridala ĎALŠÍ 1 riadok BEZ dodávateľa ("40287" znova,
  // objednávka "9008" v stave 'nedostupne') — "(bez dodávateľa)" mala preto
  // 5, "Všetci" 8, a súhrn dostal novú vetvu "Nedostupné 1".
  // issue 443: fixtúra pridala DRUHÚ nedostupnú objednávku "9099" (znova "40287"
  // bez dodávateľa) — aby "Nedostupné tovary" mala skupinu s 2 objednávkami pre
  // súčtový odznak — takže "(bez dodávateľa)" má 6 objednávkových riadkov,
  // "Všetci" 9 a "Nedostupné 2".
  // issue 521: čip "Všetci" a "(bez dodávateľa)" počítajú `objednávkové_riadky +
  // predajňové (floor) riadky` (`OrdersToolbar.tsx`) — a súbežný spec
  // (`floor-orders-board.spec`/`floor-notes.spec`) môže mať v CI (`workers:
  // undefined`) v tom istom čase NEVYBAVENÝ floor_note s pripnutým E2E-PREDAJNA
  // produktom (bez dodávateľa → padá do "(bez dodávateľa)"), čo tieto DVA počty
  // prechodne o 1 zvýši. Preto sa asertuje len FORMÁT (regex), nie presné číslo
  // (vzor issue 445/185 pre zdieľanú/súbežne-mutovateľnú hodnotu). POZOR: aj
  // `orders-summary` "ostáva vybaviť N z M" nižšie SČÍTAVA floor KUSY do
  // total/remaining (`OrdersToolbar.tsx:39`), takže je rovnako floor-mutovateľné
  // a tiež sa regexuje. FLOOR-IMMUNE (a preto exact) ostáva: per-dodávateľské
  // čipy DODAVATEL-TEST-1 (1) a DODAVATEL-TEST-2 (2) (floor riadky nikdy
  // nepatria reálnemu dodávateľovi), súhrn zúžený na DODAVATEL-TEST-1
  // ("2 z 2 · Čaká sa 2" — jeho skupina nemá floor riadky), a rozpis
  // "Čaká sa"/"Nedostupné" (`OrdersToolbar.tsx:36` baseSummary = LEN order riadky,
  // floor sa doň nemieša), ktorý v regexoch nižšie ostáva exact.
  await expect(page.getByTestId("supplier-chip-all")).toHaveText(/^Všetci \(\d+\)$/);
  await expect(page.getByTestId("supplier-chip-DODAVATEL-TEST-1")).toHaveText("DODAVATEL-TEST-1 (1)");
  await expect(page.getByTestId("supplier-chip-DODAVATEL-TEST-2")).toHaveText("DODAVATEL-TEST-2 (2)");
  await expect(page.getByTestId("supplier-chip-(bez dodávateľa)")).toHaveText(/^\(bez dodávateľa\) \(\d+\)$/);

  // issue 452: čipy dodávateľov idú ABECEDNE (case-insensitive, slovenské
  // locale), "Všetci" prvý, "(bez dodávateľa)" naposledy — over skutočné
  // poradie v DOM (nielen prítomnosť/počty vyššie). Seedované skupiny:
  // DODAVATEL-TEST-1, DODAVATEL-TEST-2, (bez dodávateľa).
  const poradieČipov = (await page.locator(".chip-row .chip").allTextContents()).map((t) => t.replace(/\s*\(\d+\)\s*$/, ""));
  expect(poradieČipov).toEqual(["Všetci", "DODAVATEL-TEST-1", "DODAVATEL-TEST-2", "(bez dodávateľa)"]);

  const summary = page.getByTestId("orders-summary");
  // issue 260: `orders-summary` (`formatOrderSummaryText`/`summarizeOrderLines`)
  // sčíta MNOŽSTVÁ (`quantity`), nie počet riadkov — chip-y vyššie ("Všetci
  // (8)" a pod.) ZOSTÁVAJÚ počtom riadkov (`group.lines.length`, nezmenené).
  // Súčet kusov naprieč 9 riadkami: 4859/46 caka_sa=2, 40287(9002)
  // objednane=1, 60055/10(9004)=3, 60055/10(9005)=2, 60035/L=1, 60035/M=1,
  // 278=1, 40287(9008) nedostupne=1, 40287(9099) nedostupne=1 (issue 443) →
  // total 13, z toho nevybavené všetky (nič nie je odškrtnuté, issue 614), "Čaká sa" 2 (caka_sa kus), "Nedostupné" 2.
  // issue 521: "N z M" je floor-mutovateľné (súbežný E2E-PREDAJNA floor riadok
  // pridá svoje kusy do total aj remaining) → regex; "Čaká sa 2 · Nedostupné 2"
  // (iba order riadky) ostáva exact.
  await expect(summary).toHaveText(/^Ostáva vybaviť \d+ z \d+ · Čaká sa 2 · Nedostupné 2$/);

  // Klik na chip DODAVATEL-TEST-1 zúži zoznam len na jeho skupinu.
  await page.getByTestId("supplier-chip-DODAVATEL-TEST-1").click();
  await expect(page.getByTestId("supplier-DODAVATEL-TEST-1")).toBeVisible();
  await expect(page.getByTestId("supplier-(bez dodávateľa)")).not.toBeVisible();
  // issue 260: jediný riadok tejto skupiny (4859/46) má `quantity: 2` —
  // súhrn preto sčíta 2 kusy, nie 1 riadok.
  await expect(summary).toHaveText("DODAVATEL-TEST-1: ostáva vybaviť 2 z 2 · Čaká sa 2");

  // issue 187: objednaná veľkosť musí byť na riadku VIDIEŤ — obsluha podľa
  // nej objednáva u dodávateľa. Fixtúrový variant "4859/46" má veľkosť "46"
  // (`sizeLabel` sa odvodzuje z časti kódu za lomkou, `map-row.ts`).
  await expect(page.getByTestId("supplier-DODAVATEL-TEST-1").locator(".ord-size")).toHaveText("46");

  // Klik na "(bez dodávateľa)" prepne filter na druhého dodávateľa.
  await page.getByTestId("supplier-chip-(bez dodávateľa)").click();
  await expect(page.getByTestId("supplier-(bez dodávateľa)")).toBeVisible();
  await expect(page.getByTestId("supplier-DODAVATEL-TEST-1")).not.toBeVisible();
  // issue 176/443: dve 'nedostupne' objednávky "9008"+"9099" patria do "(bez
  // dodávateľa)" (variant "40287" nemá dodávateľa) — celkový počet order riadkov
  // je 6, "Nedostupné 2", "ostáva vybaviť" 6 (nič nie je odškrtnuté, issue 614).
  // issue 521: "(bez dodávateľa)" je práve tá skupina, do ktorej padajú súbežné
  // E2E-PREDAJNA floor riadky, takže "N z M" tu je floor-mutovateľné → regex;
  // "Nedostupné 2" (iba order riadky) ostáva exact.
  await expect(summary).toHaveText(/^\(bez dodávateľa\): ostáva vybaviť \d+ z \d+ · Nedostupné 2$/);

  // Späť na "Všetci" — obe skupiny opäť viditeľné.
  await page.getByTestId("supplier-chip-all").click();
  await expect(page.getByTestId("supplier-DODAVATEL-TEST-1")).toBeVisible();
  await expect(page.getByTestId("supplier-(bez dodávateľa)")).toBeVisible();

  // issue 614: riadok v stave "caka_sa" BEZ fajky nie je vybavený — čip
  // nesvieti ako hotový a „skryť vybavené" riadok neskryje.
  await expect(page.getByTestId("supplier-chip-DODAVATEL-TEST-1")).not.toHaveClass(/done/);
  const toggle = page.getByTestId("orders-hide-resolved-toggle");
  await expect(toggle).toHaveText("👁 Skryť vybavené");
  await toggle.click();
  await expect(toggle).toHaveText("🙈 Vybavené skryté");
  await expect(page.getByTestId("supplier-DODAVATEL-TEST-1")).toBeVisible();

  // Odškrtnutá skupina sa skryje, "(bez dodávateľa)" ostáva viditeľná.
  await odskrtniDodavatela(page, "DODAVATEL-TEST-1");
  await page.reload();
  await expect(page.getByTestId("supplier-(bez dodávateľa)")).toBeVisible();
  await expect(page.getByTestId("supplier-DODAVATEL-TEST-1")).not.toBeVisible();
  await expect(page.getByTestId("supplier-chip-DODAVATEL-TEST-1")).toHaveClass(/done/);

  // Prepínač prežije obnovenie stránky (localStorage, issue 61's hlavná požiadavka).
  await page.reload();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();
  await expect(page.getByTestId("orders-hide-resolved-toggle")).toHaveText("🙈 Vybavené skryté");
  await expect(page.getByTestId("supplier-DODAVATEL-TEST-1")).not.toBeVisible();

  // Vypnutie prepínača vráti skrytú skupinu späť.
  await page.getByTestId("orders-hide-resolved-toggle").click();
  await expect(page.getByTestId("supplier-DODAVATEL-TEST-1")).toBeVisible();

  // issue 148: vybraný dodávateľ prežije obnovenie stránky (localStorage) —
  // rovnaký mechanizmus, aký `hideResolved` má už od issue 61 vyššie.
  await page.getByTestId("supplier-chip-(bez dodávateľa)").click();
  await expect(page.getByTestId("supplier-chip-(bez dodávateľa)")).toHaveClass(/active/);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();
  await expect(page.getByTestId("supplier-chip-(bez dodávateľa)")).toHaveClass(/active/);
  await expect(page.getByTestId("supplier-(bez dodávateľa)")).toBeVisible();
  await expect(page.getByTestId("supplier-DODAVATEL-TEST-1")).not.toBeVisible();

  // Späť na "Všetci" — zvyšok testu (šírkové kontroly nižšie) potrebuje OBE skupiny.
  await page.getByTestId("supplier-chip-all").click();
  await expect(page.getByTestId("supplier-DODAVATEL-TEST-1")).toBeVisible();

  // issue 95: stránka sa NIKDY nesmie posúvať vodorovne, na žiadnej zo
  // štyroch testovaných šírok — keď je tabuľka širšia než dostupné miesto,
  // posúva sa len jej VLASTNÝ obal (`.orders-table-wrap`), nikdy
  // `document.body`. Rovnaký účet z tohto testu ostáva prihlásený, žiadne
  // ďalšie prihlásenie netreba (šetrí `MAX_ATTEMPTS` rozpočet —
  // `.claude/rules/frontend-design.md`).
  //
  // issue 105 bod 1: naživo namerané pretekanie hlavičiek stĺpcov
  // (`th.scrollWidth > th.clientWidth`, napr. "OBJEDNANÉ"/"OBJEDNÁVKA" sa pri
  // 1280px zlievali so susednou hlavičkou) sa unit testom (JSDOM nerenderuje
  // skutočné šírky) ani doterajším 3-šírkovým behom (chýbalo 1440px)
  // nezachytilo — teraz sa kontroluje KAŽDÁ `<th>` na VŠETKÝCH štyroch
  // šírkach, ktoré ticket predpisuje.
  for (const width of [1280, 1440, 1600, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    const { bodyWidth, viewportWidth, pretekajuceHlavicky } = await page.evaluate(() => ({
      bodyWidth: document.body.scrollWidth,
      viewportWidth: window.innerWidth,
      pretekajuceHlavicky: [...document.querySelectorAll<HTMLTableCellElement>(".orders-table th")]
        .filter((th) => th.scrollWidth > th.clientWidth)
        .map((th) => `"${th.textContent}" (${String(th.scrollWidth)}px text vs ${String(th.clientWidth)}px bunka)`),
    }));
    expect(bodyWidth, `šírka okna ${String(width)}px`).toBeLessThanOrEqual(viewportWidth);
    expect(pretekajuceHlavicky, `pretekajúce hlavičky pri ${String(width)}px`).toEqual([]);
  }

  // Priblíženie prehliadača (majiteľ: "ked aj scalujem tak sa ten stred
  // nescaluje") — CSS `zoom` je Chromium's náprotivok Ctrl+/- priblíženia,
  // `documentElement.clientWidth` sa pod ním prepočíta rovnako ako reálny
  // prehliadačový zoom.
  await page.evaluate(() => {
    document.documentElement.style.zoom = "1.25";
  });
  const poZoome = await page.evaluate(() => ({
    bodyWidth: document.body.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(poZoome.bodyWidth).toBeLessThanOrEqual(poZoome.clientWidth);
  await page.evaluate(() => {
    document.documentElement.style.zoom = "1";
  });

  expect(chyby).toEqual([]);
});

// issue 62: VLASTNÝ izolovaný účet (balík je už na hranici MAX_ATTEMPTS=10,
// `scripts/e2e-setup.ts`'s komentár k `E2E_SUCET_EMAIL`).
const E2E_SUCET_EMAIL = "e2e-sucet@forestshop.sk";

// issue 62: `scripts/e2e-setup.ts` zakladá DVE objednávky (9004 + 9005) od
// dvoch rôznych zákazníkov nad TÝM ISTÝM variantom "60055/10" (3 ks + 2 ks,
// obe vo východiskovom nevybavenom stave) pod novým dodávateľom
// "DODAVATEL-TEST-2".
// issue 546: chip „Σ" ukazuje CELKOVÝ súčet kusov (3 + 2 = 5) na OBOCH
// riadkoch a NEMENÍ sa pri zmene stavu riadku (bez ohľadu na stav — Štěpánova
// požiadavka). Okamžitý prepočet „bez reloadu" sa naďalej overuje cez tooltip
// (`title`), ktorého časť „nevybavené" klesne z 5 na 2 hneď po odškrtnutí
// jedného riadku ako objednaného.
test("súčet kusov toho istého produktu naprieč objednávkami dodávateľa ukazuje total a tooltip sa prepočíta hneď po zmene stavu riadku, konzola je čistá", async ({
  page,
}) => {
  const chyby = zbierajChybyKonzoly(page);

  await page.goto("/?tab=orders");
  await page.getByLabel("E-mail").fill(E2E_SUCET_EMAIL);
  await page.getByLabel("Heslo").fill(E2E_HESLO);
  await page.getByRole("button", { name: "Prihlásiť sa" }).click();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();

  const skupina = page.getByTestId("supplier-DODAVATEL-TEST-2");
  await expect(skupina).toBeVisible();

  const riadokPrva = skupina.locator("[data-testid^='order-line-']").filter({ hasText: "E2E Zákazník Súčet Prvá" });
  const riadokDruha = skupina.locator("[data-testid^='order-line-']").filter({ hasText: "E2E Zákazník Súčet Druhá" });
  const chipPrva = riadokPrva.locator("[data-testid^='qty-total-']");
  const chipDruha = riadokDruha.locator("[data-testid^='qty-total-']");

  // Pred akoukoľvek zmenou: obe objednávky nevybavené → chip na OBOCH
  // riadkoch ukazuje CELKOVÝ súčet (3 + 2 = 5), tooltip nevybavené: 5.
  await expect(chipPrva).toHaveText("Σ 5");
  await expect(chipPrva).toHaveAttribute("title", "Spolu vo všetkých objednávkach: 5 ks · nevybavené: 5 ks");
  await expect(chipDruha).toHaveText("Σ 5");

  // Odškrtnutie PRVÉHO riadku (3 ks) ako objednané — `.click()`, nie
  // `.check()` (`.claude/rules/testing.md`: zápis je async, `.check()` by na
  // pomalšom CI behu prehral závod so serverovou odpoveďou).
  const checkboxPrva = riadokPrva.locator("input[type='checkbox']");
  await checkboxPrva.click();
  await expect(checkboxPrva).toBeChecked();

  // issue 546: text chipu je CELKOVÝ súčet a NEMENÍ sa pri zmene stavu (Σ 5
  // ostáva na OBOCH riadkoch). Okamžitý prepočet (bez `page.reload()`) sa
  // prejaví v tooltipe: „nevybavené" klesne z 5 na 2 hneď, na OBOCH riadkoch.
  await expect(chipPrva).toHaveText("Σ 5");
  await expect(chipDruha).toHaveText("Σ 5");
  await expect(chipPrva).toHaveAttribute("title", "Spolu vo všetkých objednávkach: 5 ks · nevybavené: 2 ks");
  await expect(chipDruha).toHaveAttribute("title", "Spolu vo všetkých objednávkach: 5 ks · nevybavené: 2 ks");
  await expect(page.getByRole("alert")).toHaveCount(0);

  expect(chyby).toEqual([]);
});

test("manažér vidí otvorené objednávky zoskupené podľa dodávateľa, konzola je čistá", async ({ page }) => {
  const chyby = zbierajChybyKonzoly(page);

  await page.goto("/?tab=orders");
  await page.getByLabel("E-mail").fill("e2e@forestshop.sk");
  await page.getByLabel("Heslo").fill(E2E_HESLO);
  await page.getByRole("button", { name: "Prihlásiť sa" }).click();

  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();

  // `scripts/e2e-setup.ts` zakladá objednávku 9001 nad variantom "4859/46",
  // ktorý má v exporte skutočného dodávateľa "DODAVATEL-TEST-1".
  const skupinaDodavatel = page.getByTestId("supplier-DODAVATEL-TEST-1");
  await expect(skupinaDodavatel).toBeVisible();
  const riadokAlfa = skupinaDodavatel.locator("[data-testid^='order-line-']");
  await expect(riadokAlfa).toContainText("9001");
  await expect(riadokAlfa).toContainText("E2E Zákazník Alfa");
  await expect(riadokAlfa).toContainText("Nohavice Hart Wild-T");
  await expect(riadokAlfa).toContainText("2");
  await expect(riadokAlfa).toContainText("Čaká sa");
  // issue 64: poznámka k objednávke je pre `canChangeState` role (tento účet
  // je "manazer") editovateľný `<input>`, nie prostý text — `toContainText`
  // číta `textContent`, ktorý hodnotu `<input>` NEOBSAHUJE. Skutočnú hodnotu
  // preto overuje `toHaveValue` na samotnom vstupe (rovnaký dôvod ako
  // `.claude/rules/testing.md`'s poznámka o jest-dom matcheroch — tu ide o
  // Playwright, nie vitest, ale princíp "vstup nie je text" je ten istý).
  // (Aria-label nesie kód "4859/46" — dôkaz, že ide o SPRÁVNY riadok.)
  await expect(riadokAlfa.getByLabel("Poznámka k objednávke 9001 / 4859/46")).toHaveValue("Zavolať pred doručením");

  // issue 67: fixtúra ("4859/46") má reálny holý odkaz na dodávateľa
  // (`internalNote`) — over cez map-row.test.ts, ak sa fixtúra niekedy zmení.
  // issue 117: dodávateľský kód (`externalCode`, "OB832") sa už NIKDE
  // nezobrazuje (majiteľ ho nepoužíva) — appka drží už len samotný odkaz.
  // issue 119: odkaz je teraz veľké IKONOVÉ tlačidlo (nie textový odkaz) —
  // href/target/rel ostávajú, PLUS klikacia plocha musí byť aspoň 36×36px
  // pri 1280px (ticketov vlastný akceptačný test).
  const odkazAlfa = riadokAlfa.getByRole("link", { name: "Odkaz na dodávateľa" });
  await expect(odkazAlfa).toHaveAttribute("href", "https://www.huntingshop.eu/wild-t-green-nohavice");
  await expect(odkazAlfa).toHaveAttribute("target", "_blank");
  await expect(odkazAlfa).toHaveAttribute("rel", "noreferrer noopener");
  await expect(riadokAlfa).not.toContainText("OB832");
  const boxOdkazAlfa = await odkazAlfa.boundingBox();
  expect(boxOdkazAlfa?.width ?? 0, "šírka klikacej plochy odkazu na dodávateľa pri 1280px").toBeGreaterThanOrEqual(36);
  expect(boxOdkazAlfa?.height ?? 0, "výška klikacej plochy odkazu na dodávateľa pri 1280px").toBeGreaterThanOrEqual(
    36,
  );

  // issue 65: zákaznícky odkaz (`remark`, read-only) + priamy odkaz do
  // Shoptet administrácie (`adminUrl`) — objednávka 9001.
  // issue 99: klikateľné je samotné ČÍSLO objednávky (nie samostatná ikonka
  // `🔗` vedľa neho, ktorá predtým niesla ten istý odkaz) — over href/target/
  // rel AJ to, že viditeľný text TOHTO konkrétneho odkazu je presne číslo
  // objednávky (`toHaveText` je PRESNÁ zhoda — dokazuje, že vnútri NIE JE
  // žiadna ikonka). issue 119: `🔗` odteraz LEGITÍMNE existuje inde v tom
  // istom riadku (odkaz na dodávateľa, over vyššie) — kontrola sa preto
  // SKOPUJE na `adminOdkazAlfa` samotný, nie na celý `riadokAlfa`.
  await expect(riadokAlfa).toContainText("Prosím doručiť len v piatok");
  // issue 164: interná poznámka e-shopu (`shopRemark`, read-only, LEN cudzí
  // text — appkin vlastný blok nie je v tomto texte prítomný, takže sa
  // celý zobrazí nezmenený). Nemá žiadny vstup/textarea — appka na ňu nemá
  // žiadnu zápisovú cestu vôbec.
  await expect(riadokAlfa).toContainText("Sklad potvrdil, pripravené na vyzdvihnutie");
  const adminOdkazAlfa = riadokAlfa.getByRole("link", { name: "Otvoriť objednávku 9001 v administrácii Shoptet" });
  await expect(adminOdkazAlfa).toHaveAttribute(
    "href",
    "https://www.forestshop.sk/admin/vyhladavanie/?string=9001&src=orders",
  );
  await expect(adminOdkazAlfa).toHaveAttribute("target", "_blank");
  await expect(adminOdkazAlfa).toHaveText("9001");
  await expect(riadokAlfa.getByRole("link", { name: "Otvoriť objednávku" })).toHaveCount(1);
  // Objednávka 9001 je stará a NEodškrtnutá — upozornenie na starú objednávku
  // svieti aj v stave "caka_sa" (issue 614).
  await expect(riadokAlfa.locator("[data-testid^='stale-badge-']")).toHaveCount(1);
  // issue 276: "4859/46" NEMÁ riadok v `shop_product_url` (feed pre
  // porovnávače, `scripts/e2e-setup.ts` ho seeduje LEN pre "40287"/
  // "PREP-2") — kód sa preto zobrazí ako obyčajný, nekliknuteľný text
  // (akceptačná podmienka 2), nikdy vyhľadávací fallback.
  const kodAlfa = riadokAlfa.getByText("4859/46", { exact: true });
  await expect(kodAlfa).toBeVisible();
  expect(await kodAlfa.evaluate((el) => el.tagName)).toBe("SPAN");
  await expect(riadokAlfa.getByRole("link", { name: "Otvoriť produkt 4859/46 na našom eshope" })).toHaveCount(0);

  // Objednávka 9002 je nad variantom "40287", ktorý nemá dodávateľa
  // (`product.supplier` je `null`) — zoskupí sa pod zástupný kľúč, nie pod
  // "null" a nezmizne.
  const skupinaBezDodavatela = page.getByTestId("supplier-(bez dodávateľa)");
  await expect(skupinaBezDodavatela).toBeVisible();
  // issue 63: fixtúra pridala ĎALŠIE 2 riadky BEZ dodávateľa (objednávka
  // 9006), issue 121 pridalo ĎALŠÍ 1 (objednávka 9007) — skupina má teraz 4
  // riadky, `.filter({ hasText })` zúži presne na riadok objednávky 9002
  // (inak by `[data-testid^='order-line-']` zhodou viacerých prvkov spadlo
  // na strict-mode violation).
  const riadokBez = skupinaBezDodavatela.locator("[data-testid^='order-line-']").filter({ hasText: "9002" });
  await expect(riadokBez).toContainText("9002");
  await expect(riadokBez).toContainText("E2E Zákazník Bez dodávateľa");
  await expect(riadokBez).toContainText("Čiapka Polar FOREST");
  // issue 117: variant kód sa PREDTÝM nikde nezobrazoval viditeľne (zostal
  // len v aria-label na obale stavových tlačidiel, issue 161) — issue 276
  // ho vrátilo naspäť, pod číslo objednávky, ako odkaz na náš eshop.
  // `scripts/e2e-setup.ts` seeduje `shop_product_url` riadok pre "40287"
  // (preklik na eshop pre "Nedostupné tovary", issue 238) — TEN ISTÝ riadok
  // (kľúčovaný len kódom variantu, nie objednávkou) sa preto použije aj tu.
  const kodBez = riadokBez.getByRole("link", { name: "Otvoriť produkt 40287 na našom eshope" });
  await expect(kodBez).toHaveAttribute("href", "https://www.forestshop.sk/e2e-nedostupne-40287/");
  await expect(kodBez).toHaveAttribute("target", "_blank");
  await expect(kodBez).toHaveText("40287");
  await expect(riadokBez.getByLabel("Zmeniť stav riadku objednávky 9002 / 40287")).toBeVisible();
  // Predvolený stav riadku (schema default "objednane") a chýbajúca veľkosť —
  // issue 60/577: premenované na "Nemáme" (slovo "Objednané" teraz patrí
  // výlučne novému odškrtávaciemu políčku).
  await expect(riadokBez).toContainText("Nemáme");

  // issue 65: objednávka 9002 zámerne nesie placedAt hlboko v minulosti
  // (`scripts/e2e-setup.ts`) a zostáva NEVYBAVENÁ (predvolený stav) — presne
  // ten prípad, ktorý má dostať upozornenie ⚠️ na starú objednávku.
  // issue 127: viditeľný text je od tohto ticketu skrátený na "N d" (nie
  // "N dní") — plný text ostáva v `title` tooltipe, overenom nižšie.
  const staleBadgeBez = riadokBez.locator("[data-testid^='stale-badge-']");
  await expect(staleBadgeBez).toBeVisible();
  await expect(staleBadgeBez).toContainText("⚠️");
  await expect(staleBadgeBez).toContainText("d");
  await expect(staleBadgeBez).toHaveAttribute("title", /dní/);

  expect(chyby).toEqual([]);
});

// #25: manažér prepne stav riadku cez tlačidlá v UI (issue 161: predtým
// `<select>`, majiteľ ho odmietol) a zmena PRETRVÁ po obnovení stránky. Zápis
// stavu a audit bežia v JEDNEJ transakcii (`modules/orders/state.ts`) —
// pretrvanie po reloade je teda dôkazom, že transakcia skutočne commitla
// (audit zápis neyhodil výnimku, ktorá by ju bola vrátila späť). Samotný
// obsah auditového riadku (kto, kedy, z akého stavu do akého) overuje
// integračný test (`apps/api/tests/orders-http.integration.test.ts`) priamo
// nad databázou — tam patrí kontrola stĺpcov DB riadku, nie do e2e.
test("manažér prepne stav riadku klikom na tlačidlo, zmena pretrvá po obnovení stránky, konzola je čistá", async ({
  page,
}) => {
  const chyby = zbierajChybyKonzoly(page);

  await page.goto("/?tab=orders");
  await page.getByLabel("E-mail").fill("e2e@forestshop.sk");
  await page.getByLabel("Heslo").fill(E2E_HESLO);
  await page.getByRole("button", { name: "Prihlásiť sa" }).click();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();

  // Objednávka 9001 (dodávateľ "DODAVATEL-TEST-1") má riadok so stavom
  // "caka_sa" (`scripts/e2e-setup.ts`).
  const riadok = page.getByTestId("supplier-DODAVATEL-TEST-1").locator("[data-testid^='order-line-']");
  const tlacidloCakaSa = riadok.getByRole("radio", { name: "Čaká sa" });
  const tlacidloSkladom = riadok.getByRole("radio", { name: "Skladom" });
  await expect(tlacidloCakaSa).toHaveAttribute("aria-checked", "true");

  await tlacidloSkladom.click();
  // `aria-checked` na KONKRÉTNOM tlačidle skutočne čaká, kým lokálny
  // optimistický update prebehne (deje sa AŽ po úspešnom vyriešení PATCH
  // promisu, `OrdersSection.tsx`'s `changeState`), čím zaručuje, že zápis je
  // na serveri potvrdený PRED nasledujúcim reloadom — bez tejto zmeny mohol
  // pod pomalším CI behom `page.reload()` predbehnúť ešte neuzavretý zápis a
  // nasledujúca kontrola po reloade náhodne zlyhala.
  await expect(tlacidloSkladom).toHaveAttribute("aria-checked", "true");
  await expect(tlacidloCakaSa).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("alert")).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();
  const riadokPoReloade = page.getByTestId("supplier-DODAVATEL-TEST-1").locator("[data-testid^='order-line-']");
  await expect(riadokPoReloade.getByRole("radio", { name: "Skladom" })).toHaveAttribute("aria-checked", "true");

  expect(chyby).toEqual([]);
});

// #31: e-mailový kontakt dodávateľa, cez skutočný prehliadač nad reálne
// naimportovanými fixtúrovými dátami (`scripts/e2e-setup.ts`). issue 118:
// majiteľ, doslovne "zatial skry este to nebudeme pouzivat" — appka SKRÝVA
// (nemaže) tlačidlá "📋 Kopírovať objednávku"/"✉️ Poslať objednávku
// e-mailom" (`orderScreenFlags.ts`'s `SHOW_ORDER_MAIL_ACTIONS`), takže sa už
// nedajú kliknúť naživo — samotný náhľad/odoslanie mailu naďalej overuje
// `OrdersSection.mailActions.test.tsx` (flag prepnutý na `true`) + backendová
// logika (`apps/api/tests/supplier-mail.integration.test.ts`). E2E tu overuje
// SKUTOČNÝ prehliadačový workflow, ktorý ostáva dostupný: nastavenie e-mailu
// (perzistuje po reloade) + skutočnú NEPRÍTOMNOSŤ oboch skrytých tlačidiel.
test("manažér nastaví e-mail dodávateľa, zmena pretrvá po obnovení stránky; tlačidlá kopírovania/odoslania mailom sú skryté (issue 118), konzola je čistá", async ({
  page,
}) => {
  const chyby = zbierajChybyKonzoly(page);

  await page.goto("/?tab=orders");
  await page.getByLabel("E-mail").fill("e2e@forestshop.sk");
  await page.getByLabel("Heslo").fill(E2E_HESLO);
  await page.getByRole("button", { name: "Prihlásiť sa" }).click();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();

  const skupinaTest1 = page.getByTestId("supplier-DODAVATEL-TEST-1");
  await skupinaTest1.getByRole("button", { name: "Upraviť e-mail" }).click();
  await skupinaTest1.getByLabel("E-mail dodávateľa DODAVATEL-TEST-1").fill("test1@dodavatel.example");
  // issue 64: `{ exact: true }` — skupina teraz obsahuje AJ tlačidlo na
  // uloženie poznámky k objednávke ("💾", aria-label "Uložiť poznámku k
  // objednávke…"), ktorého accessible name OBSAHUJE "Uložiť" ako substring
  // (rovnaký zistený vzor ako issue 63 nižšie, `.claude/rules/http-routes.md`
  // susedný komentár vysvetľuje princíp: oprava patrí na stranu TOHTO
  // (existujúceho, užšieho) locatora).
  await skupinaTest1.getByRole("button", { name: "Uložiť", exact: true }).click();
  await expect(skupinaTest1.getByText("E-mail dodávateľa: test1@dodavatel.example")).toBeVisible();

  await page.reload();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();
  await expect(
    page.getByTestId("supplier-DODAVATEL-TEST-1").getByText("E-mail dodávateľa: test1@dodavatel.example"),
  ).toBeVisible();

  // issue 118 akceptačné kritérium: naživo overiť, že tlačidlá nie sú na
  // obrazovke — nikde na celej stránke, bez ohľadu na skupinu/e-mail stav.
  await expect(page.getByRole("button", { name: "✉️ Poslať objednávku e-mailom" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "📋 Kopírovať objednávku" })).toHaveCount(0);
  await expect(page.getByText("Pre odoslanie mailom treba najprv nastaviť e-mail dodávateľa.")).toHaveCount(0);
  // Hromadné tlačidlo (mimo issue 118's scope) ostáva viditeľné.
  await expect(
    page.getByTestId("supplier-(bez dodávateľa)").getByRole("button", { name: "✔ Označiť skupinu ako objednané" }),
  ).toBeVisible();

  expect(chyby).toEqual([]);
});

// issue 59: VLASTNÝ izolovaný účet (nie zdieľaný `e2e@forestshop.sk`) —
// balík je už na hranici `MAX_ATTEMPTS=10` (viď `scripts/e2e-setup.ts`'s
// komentár k `E2E_NAV_EMAIL`), ďalšie prihlásenie pod zdieľaným účtom by ho
// prekročilo.
const E2E_OTVORENE_STAVY_EMAIL = "e2e-otvorene-stavy@forestshop.sk";

// `scripts/e2e-setup.ts` zakladá TRETIU objednávku (9003, zákazník "E2E
// Zákazník Uzavretá") so stavom "E2E-Uzavreta" — zámerne MIMO predvoleného
// otvoreného zoznamu ("Vybavuje sa"). Test dokazuje OBE polovice ticketu
// naraz: (a) uzavretá objednávka sa v "Na objednanie" vôbec neukáže, (b) po
// pridaní jej stavu cez nastavenie priamo v UI sa objaví bez reloadu —
// presne "zoznam reaguje na zmenu nastavenia".
test("uzavretá objednávka sa v 'Na objednanie' neukáže, kým sa jej stav nepridá do nastavenia, konzola je čistá", async ({ page }) => {
  const chyby = zbierajChybyKonzoly(page);

  await page.goto("/?tab=orders");
  await page.getByLabel("E-mail").fill(E2E_OTVORENE_STAVY_EMAIL);
  await page.getByLabel("Heslo").fill(E2E_HESLO);
  await page.getByRole("button", { name: "Prihlásiť sa" }).click();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();

  const skupinaBezDodavatela = page.getByTestId("supplier-(bez dodávateľa)");
  await expect(skupinaBezDodavatela).toBeVisible();
  await expect(skupinaBezDodavatela).not.toContainText("E2E Zákazník Uzavretá");

  const panel = page.getByTestId("order-open-statuses-panel");
  await panel.getByRole("button", { name: "⚙️ Nastavenie stavov objednávok" }).click();
  const textarea = panel.getByTestId("order-open-statuses-textarea");
  await expect(textarea).toHaveValue("Vybavuje sa");

  // Pridáva sa (nikdy nenahrádza) k existujúcemu zoznamu — 9001/9002 (stav
  // "Vybavuje sa") musia zostať viditeľné aj po uložení.
  await textarea.fill("Vybavuje sa\nE2E-Uzavreta");
  await panel.getByRole("button", { name: "💾 Uložiť" }).click();
  await expect(panel.getByRole("status")).toContainText("Uložené");

  await expect(skupinaBezDodavatela).toContainText("E2E Zákazník Uzavretá");
  // Pôvodné objednávky (default stav) ostávajú viditeľné — pridanie stavu do
  // zoznamu nikdy neodstráni iný, už nastavený stav.
  await expect(skupinaBezDodavatela).toContainText("E2E Zákazník Bez dodávateľa");
  const skupinaTest1 = page.getByTestId("supplier-DODAVATEL-TEST-1");
  await expect(skupinaTest1).toContainText("9001");

  expect(chyby).toEqual([]);
});

// issue 60: VLASTNÝ izolovaný účet — balík je už na hranici MAX_ATTEMPTS=10
// (viď `scripts/e2e-setup.ts`'s komentár k `E2E_OBJEDNANE_EMAIL`).
const E2E_OBJEDNANE_EMAIL = "e2e-objednane@forestshop.sk";

// issue 60: odškrtávacie políčko "objednané u dodávateľa" (per riadok) a
// hromadné označenie/zrušenie CELEJ skupiny naraz. Používa skupinu
// "DODAVATEL-TEST-1" (objednávka 9001, JEDINÝ riadok) — nie
// "(bez dodávateľa)", ktorú iný test v tomto súbore (uzavretá objednávka
// vyššie) môže medzičasom rozšíriť o druhý riadok; DODAVATEL-TEST-1 má vždy
// presne jeden riadok bez ohľadu na poradie behu ostatných testov v súbore.
test("manažér odškrtne riadok ako objednaný a hromadne označí/zruší celú skupinu, konzola je čistá", async ({ page }) => {
  const chyby = zbierajChybyKonzoly(page);

  await page.goto("/?tab=orders");
  await page.getByLabel("E-mail").fill(E2E_OBJEDNANE_EMAIL);
  await page.getByLabel("Heslo").fill(E2E_HESLO);
  await page.getByRole("button", { name: "Prihlásiť sa" }).click();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();

  const skupina = page.getByTestId("supplier-DODAVATEL-TEST-1");
  const riadok = skupina.locator("[data-testid^='order-line-']");
  const checkbox = riadok.locator("input[type='checkbox']");
  await expect(checkbox).not.toBeChecked();
  await expect(riadok).not.toHaveClass(/ordered/);

  // Per riadok — odškrtnutie stlmí CELÝ riadok a pretrvá po obnovení stránky.
  // `.click()`, NIE `.check()` — `.check()` si sám ihneď po kliku overí stav,
  // no zápis je async (POST na server), takže by na pomalšom CI behu zlyhal
  // presne rovnakým dôvodom ako `<select>` v teste vyššie
  // (`.claude/rules/testing.md`): `expect(...).toBeChecked()` nižšie SKUTOČNE
  // čaká (opakovane skúša), kým sa lokálny optimistický update po vyriešení
  // promisu prejaví.
  // issue 614: dodávateľ sčervenie („hotový") až odškrtnutím.
  const cip = page.getByTestId("supplier-chip-DODAVATEL-TEST-1");
  await expect(cip).not.toHaveClass(/done/);
  await checkbox.click();
  await expect(checkbox).toBeChecked();
  await expect(riadok).toHaveClass(/ordered/);
  await expect(cip).toHaveClass(/done/);
  await expect(page.getByRole("alert")).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();
  const riadokPoReloade = page.getByTestId("supplier-DODAVATEL-TEST-1").locator("[data-testid^='order-line-']");
  await expect(riadokPoReloade.locator("input[type='checkbox']")).toBeChecked();

  // Hromadné tlačidlo — skupina je UŽ celá objednaná, tlačidlo preto ponúka
  // ZRUŠENIE (opačný smer), nie opätovné označenie.
  const zrusitTlacidlo = skupina.getByRole("button", { name: "↺ Zrušiť označenie skupiny" });
  await expect(zrusitTlacidlo).toBeVisible();
  await zrusitTlacidlo.click();
  await expect(riadokPoReloade.locator("input[type='checkbox']")).not.toBeChecked();
  await expect(riadokPoReloade).not.toHaveClass(/ordered/);
  await expect(cip).not.toHaveClass(/done/);

  // Tlačidlo sa prepne späť na "označiť" a hromadné označenie funguje aj
  // opačným smerom.
  const oznacitTlacidlo = skupina.getByRole("button", { name: "✔ Označiť skupinu ako objednané" });
  await oznacitTlacidlo.click();
  await expect(riadokPoReloade.locator("input[type='checkbox']")).toBeChecked();

  expect(chyby).toEqual([]);
});

// issue 64: rovnaký mechanizmus a dôvod ako `E2E_PRIRADENIE_EMAIL`/
// `E2E_OBJEDNANE_EMAIL` vyššie — balík je UŽ na hranici `MAX_ATTEMPTS`
// (komentár pri `E2E_NAV_EMAIL` v `scripts/e2e-setup.ts`).
const E2E_KOMENTAR_EMAIL = "e2e-komentar@forestshop.sk";

// issue 64: manažérova voľná poznámka k CELEJ objednávke. Používa objednávku 9001
// (skupina "DODAVATEL-TEST-1", JEDINÝ riadok, seedovaná s poznámkou "Zavolať
// pred doručením") — test EDITUJE túto zdieľanú poznámku, ale nepridáva ani
// nepresúva žiadny riadok (na rozdiel od testu priradenia nižšie), takže
// nemení počty, na ktoré sa spolieha test odškrtávania vyššie ("skupina má
// vždy presne 1 riadok"). Poznámka sa na konci VRÁTI na pôvodnú hodnotu —
// hygiena zdieľaných dát pre prípadné ďalšie testy pridané neskôr v tomto
// súbore (rovnaká disciplína ako restore-at-end kdekoľvek inde v projekte).
test("manažér napíše a upraví poznámku k objednávke, zmena pretrvá po obnovení stránky, konzola je čistá", async ({
  page,
}) => {
  const chyby = zbierajChybyKonzoly(page);

  await page.goto("/?tab=orders");
  await page.getByLabel("E-mail").fill(E2E_KOMENTAR_EMAIL);
  await page.getByLabel("Heslo").fill(E2E_HESLO);
  await page.getByRole("button", { name: "Prihlásiť sa" }).click();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();

  const vstup = page.getByLabel("Poznámka k objednávke 9001 / 4859/46");
  await expect(vstup).toHaveValue("Zavolať pred doručením");

  await vstup.fill("Vyzdvihnúť v sklade do piatku");
  await page.getByLabel("Uložiť poznámku k objednávke 9001 / 4859/46").click();
  // `toHaveValue` skutočne čaká (opakovane skúša), kým lokálny optimistický
  // update po vyriešení PUT promisu prejaví — rovnaký dôvod ako `<select>`
  // v teste stavu vyššie (`.claude/rules/testing.md`).
  await expect(vstup).toHaveValue("Vyzdvihnúť v sklade do piatku");
  await expect(page.getByRole("alert")).toHaveCount(0);

  // issue 150: pole je odteraz `<textarea>` — Enter vloží nový riadok a
  // NEULOŽÍ (na rozdiel od predošlého jednoriadkového `<input>`, kde Enter
  // rovno uložil). Skutočné stláčanie klávesov (`pressSequentially`/`press`),
  // nie `.fill()`, aby sa overilo reálne správanie klávesnice.
  await vstup.fill("");
  await vstup.pressSequentially("prvý riadok");
  await vstup.press("Enter");
  await vstup.pressSequentially("druhý riadok (neuložený koncept)");
  await expect(vstup).toHaveValue("prvý riadok\ndruhý riadok (neuložený koncept)");

  await page.reload();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();
  const vstupPoReloade = page.getByLabel("Poznámka k objednávke 9001 / 4859/46");
  // Dôkaz, že obyčajný Enter vyššie NEuložil — po obnovení stránky je tam
  // stále posledná SKUTOČNE uložená hodnota, nie neuložený viacriadkový koncept.
  await expect(vstupPoReloade).toHaveValue("Vyzdvihnúť v sklade do piatku");

  // Ctrl+Enter ULOŽÍ viacriadkový text.
  await vstupPoReloade.fill("");
  await vstupPoReloade.pressSequentially("riadok jeden");
  await vstupPoReloade.press("Enter");
  await vstupPoReloade.pressSequentially("riadok dva");
  await vstupPoReloade.press("Control+Enter");
  await expect(vstupPoReloade).toHaveValue("riadok jeden\nriadok dva");
  await expect(page.getByRole("alert")).toHaveCount(0);

  // Vrátenie na pôvodnú hodnotu (hygiena zdieľaných fixtúrových dát).
  await vstupPoReloade.fill("Zavolať pred doručením");
  await page.getByLabel("Uložiť poznámku k objednávke 9001 / 4859/46").click();
  await expect(vstupPoReloade).toHaveValue("Zavolať pred doručením");

  expect(chyby).toEqual([]);
});

// issue 63: VLASTNÝ izolovaný účet — balík je už na hranici `MAX_ATTEMPTS`
// (komentár vyššie pri `E2E_NAV_EMAIL`). Test je ZÁMERNE POSLEDNÝ v súbore —
// priradenie MENÍ SKUPINU (presúva riadok preč z "(bez dodávateľa)"), takže
// žiadny INÝ test v tomto súbore nesmie bežať PO ňom, ak sa spolieha na
// pôvodný (nezmenený) obsah "(bez dodávateľa)" (rovnaký dôvod ako testy
// vyššie, ktoré sú tiež zámerne umiestnené podľa toho, čo mutujú).
const E2E_PRIRADENIE_EMAIL = "e2e-priradenie@forestshop.sk";

test("manažér ručne priradí dodávateľa riadku bez dodávateľa s našepkávaním, priradenie platí aj pre ĎALŠIU veľkosť toho istého produktu, konzola je čistá", async ({
  page,
}) => {
  const chyby = zbierajChybyKonzoly(page);

  await page.goto("/?tab=orders");
  await page.getByLabel("E-mail").fill(E2E_PRIRADENIE_EMAIL);
  await page.getByLabel("Heslo").fill(E2E_HESLO);
  await page.getByRole("button", { name: "Prihlásiť sa" }).click();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();

  // Riadok BEZ dodávateľa (objednávka 9006, `scripts/e2e-setup.ts`) — pole na
  // priradenie je viditeľné a prázdne (kým riadok DODAVATEL-TEST-1 s
  // katalógovým dodávateľom nemá blok priradenia VÔBEC — issue 107 bod 3
  // odstránilo predtým holú pomlčku, blok sa dnes nevykreslí vôbec, nie len
  // zobrazí "—").
  const vstupL = page.getByLabel("Priradiť dodávateľa riadku objednávky 9006 / 60035/L");
  await expect(vstupL).toBeVisible();
  await expect(vstupL).toHaveValue("");
  const bunkaTest1 = page
    .getByTestId("supplier-DODAVATEL-TEST-1")
    .locator("[data-testid^='supplier-assign-cell-']");
  await expect(bunkaTest1).toHaveCount(0);

  // Našepkávanie: known-suppliers datalist musí ponúkať UŽ existujúceho
  // dodávateľa (dôkaz, že sa berie zo skutočne načítaných skupín, nie z
  // pevného zoznamu) — nie holý ASCII-art, priamy DOM dôkaz.
  await expect(page.locator("#known-suppliers option[value='DODAVATEL-TEST-1']")).toHaveCount(1);

  await vstupL.fill("E2E Dodávateľ Priradenie");
  await page.getByLabel("Uložiť priradenie dodávateľa riadku objednávky 9006 / 60035/L").click();

  // Refetch po uložení (`OrdersSection.tsx`'s `assignSupplier`) — nová
  // skupina sa objaví, riadok "60035/L" je v nej. issue 117: variant kód sa
  // už NIKDE viditeľne nezobrazuje, takže riadok identifikuje priamo
  // priraďovací vstup (jeho aria-label nesie kód aj po uložení).
  const novaSkupina = page.getByTestId("supplier-E2E Dodávateľ Priradenie");
  await expect(novaSkupina).toBeVisible();
  await expect(novaSkupina.getByLabel("Priradiť dodávateľa riadku objednávky 9006 / 60035/L")).toHaveValue(
    "E2E Dodávateľ Priradenie",
  );

  // issue 63 bod 2: priradenie cez JEDNU veľkosť platí aj pre "60035/M" —
  // TEN ISTÝ produkt, iný riadok, nikdy ručne priradený, a napriek tomu je v
  // TEJ ISTEJ novej skupine (produktová perzistencia, `product_supplier_
  // override`).
  const vstupM = novaSkupina.getByLabel("Priradiť dodávateľa riadku objednávky 9006 / 60035/M");
  await expect(vstupM).toHaveValue("E2E Dodávateľ Priradenie");

  // Pretrvanie po obnovení stránky — priradenie je v DB (`product_supplier_
  // override`), nielen v optimistickom klientskom stave.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Na objednanie" })).toBeVisible();
  const novaSkupinaPoReloade = page.getByTestId("supplier-E2E Dodávateľ Priradenie");
  await expect(
    novaSkupinaPoReloade.getByLabel("Priradiť dodávateľa riadku objednávky 9006 / 60035/L"),
  ).toHaveValue("E2E Dodávateľ Priradenie");
  await expect(
    novaSkupinaPoReloade.getByLabel("Priradiť dodávateľa riadku objednávky 9006 / 60035/M"),
  ).toHaveValue("E2E Dodávateľ Priradenie");

  expect(chyby).toEqual([]);
});
