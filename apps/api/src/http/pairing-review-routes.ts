import { zValidator } from "@hono/zod-validator";
import type { Hono } from "hono";
import { z } from "zod";
import type { Database } from "../db/client.js";
import { log } from "../logger.js";
import { record } from "../modules/audit/service.js";
import { supplierLinkUrlBody } from "../modules/orders/supplier-link-assignment.js";
import { setPairingDecision } from "../modules/pairing-review/decisions.js";
import { getPairingReviewItem, listPairingCandidatesForProduct, listPairingReview } from "../modules/pairing-review/queries.js";
import { listSizeMarks, setSizeMark } from "../modules/pairing-review/size-marks.js";
import { listPairingVariantLinks, setPairingVariantLink } from "../modules/pairing-review/variant-links.js";
import { SearchClient } from "../modules/pairing-search/client.js";
import { createLiveSupplierInfoFetcher } from "../modules/pairing-search/live-detail-info.js";
import { isStateWritebackEnabled, setStateWritebackEnabled } from "../modules/shoptet-writeback/state-writeback-settings.js";
import { getSupplierWarehouseName, knownWarehouses, lastAcceptedStockShape, saveSupplierWarehouseName } from "../modules/shoptet-writeback/supplier-warehouse.js";
import { requireRole, requireUser, type AppBindings } from "./middleware.js";
import { requireSameOrigin } from "./origin-check.js";

// issue 387 E5: "Eshop → Párovanie" — čítanie (karty + filtre nad tým, čo
// E3/E4 zozbierali a overili). issue 387 E6: pridáva rozhodnutia (POST) +
// lazy zoznam kandidátov pre panel (GET) — rovnaké oprávnenie ako
// `product-links-routes.ts`'s zápisová trasa (`requireRole("admin",
// "manazer")` + `requireSameOrigin()`). issue 387 E7: pridáva Štart/Stop
// prepínač pre STAVOVÝ writeback (mení viditeľnosť produktov na živom
// shope) — rovnaké miesto ako zvyšok obrazovky Párovanie, rovnaký vzor ako
// existujúca `PUT /api/pairing-search/enabled`.

// Prázdna hodnota (`page=`) sa má správať ako neprítomný parameter, rovnaký
// vzor ako `restock-links-routes.ts`/`product-links-routes.ts`'s `pageParam`.
const pageParam = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.coerce.number().int().min(1).max(100_000).default(1),
);

const pairingReviewQuery = z.object({
  filter: z.enum(["unreviewed", "matched", "unmatched", "st1", "st2", "st3", "decided", "terminal", "all"]).default("unreviewed"),
  page: pageParam,
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

// `productKey` je export's `guid` (rovnaký komentár ako `product-links-
// routes.ts`'s `productLinkParam`) — bezpečné ako cestový segment.
const pairingReviewProductParam = z.object({ productKey: z.string().min(1).max(200) });

// issue 387 E6 — diskriminovaná únia presne podľa design komentára:
// `good` nenesie žiadne telo (server sám dohľadá `chosenUrl`), `manual`
// nesie `url` (zdieľaná zod validácia `supplierLinkUrlBody`, rovnaká ako
// `product-links`), zvyšné (`unavailable`/`discontinued`/`split`/`revert`) nenesú nič.
const pairingDecisionBody = z.discriminatedUnion("status", [
  z.object({ status: z.literal("good") }),
  z.object({ status: z.literal("manual"), url: supplierLinkUrlBody.shape.url }),
  z.object({ status: z.literal("unavailable") }),
  z.object({ status: z.literal("discontinued") }),
  // issue 399 — manažér už uložil per-veľkosť linky cez `variant-link`
  // trasu nižšie (samostatné volania); toto len OZNAČÍ produkt rozdelený.
  z.object({ status: z.literal("split") }),
  z.object({ status: z.literal("revert") }),
]);

const setStateWritebackEnabledBody = z.object({ enabled: z.boolean() });

// Ručná značka veľkosti: „Dodávateľ nemá" (`off`) / „Zrušiť značku" (`clear`).
// `code` v TELE z rovnakého dôvodu ako `pairingVariantLinkBody` (lomka v kóde).
const sizeMarkBody = z.object({ code: z.string().min(1).max(200), mark: z.enum(["off", "clear"]) });

// Sklad dodávateľov: presný názov skladu zo Shoptetu, `null`/"" = zrušiť.
const setSupplierWarehouseBody = z.object({ name: z.string().max(200).nullable() });

// issue 422 — rovnaká http(s)+formula-injection validácia ako ukladaná
// dodávateľská linka (`supplierLinkUrlBody`, zdieľané) — tu len na ČÍTANIE
// (query parameter, nikdy sa nezapisuje), ale schéma je rovnako vhodná:
// odmietne nevalidný/nie-http(s) vstup skôr, než sa vôbec pokúsi o fetch.
const liveSupplierInfoQuery = z.object({ url: supplierLinkUrlBody.shape.url });

// issue 399 — `code` v TELE (nie ceste), rovnaký dôvod ako `pairing.md`'s
// `variantCode`-v-tele pravidlo (kód variantu nesie lomku, napr.
// "40237/3XL" — necháva sa neoverené, či by prešiel cez URL cestový
// segment). `url`: validovaná http(s) adresa (zdieľaná `supplierLinkUrlBody`),
// ALEBO prázdny reťazec/`null` = vymazať per-veľkosť link.
const pairingVariantLinkBody = z.object({
  code: z.string().min(1).max(200),
  url: z.union([supplierLinkUrlBody.shape.url, z.literal("")]).nullable(),
});

// issue 422 — `searchClient` je voliteľný (rovnaká DI disciplína ako
// `fetchSupplierPage`/`restock`'s config v `http/app.ts`): default REÁLNY
// `SearchClient` (rovnaký vzor ako `pairing-search/run.ts`'s vlastný
// `options.searchClient ?? new SearchClient()`), testy si dodajú vlastný s
// injektovaným `Fetcher` a NIKDY nechodia na skutočnú dodávateľskú stránku.
export function registerPairingReviewRoutes(app: Hono<AppBindings>, db: Database, searchClient: SearchClient = new SearchClient()): void {
  // issue 422 — literálna 2-segmentová cesta MUSÍ byť registrovaná PRED
  // `:productKey` nižšie (`.claude/rules/http-routes.md`'s poradie-registrácie
  // pravidlo) — rovnaké miesto/dôvod ako `state-writeback-enabled` vyššie.
  const fetchLiveSupplierInfo = createLiveSupplierInfoFetcher(searchClient);
  app.get(
    "/api/pairing-review/live-supplier-info",
    requireUser(db),
    zValidator("query", liveSupplierInfoQuery),
    async (c) => c.json(await fetchLiveSupplierInfo(c.req.valid("query").url)),
  );

  // issue 387 E7 — `/api/pairing-review/state-writeback-enabled` má INÝ
  // segmentový tvar než `:productKey/candidates`/`:productKey/decision`
  // nižšie (2 segmenty za prefixom, nie `:productKey` + ďalší literál), takže
  // tu nehrozí `.claude/rules/http-routes.md`'s literal-vs-`:param` kolízia —
  // ponechané na tomto mieste kvôli tematickému zoskupeniu (Štart/Stop je
  // súčasťou tej istej obrazovky Párovanie).
  app.get("/api/pairing-review/state-writeback-enabled", requireUser(db), async (c) =>
    c.json({ enabled: await isStateWritebackEnabled(db) }),
  );

  app.put(
    "/api/pairing-review/state-writeback-enabled",
    requireSameOrigin(),
    requireUser(db),
    requireRole("admin", "manazer"),
    zValidator("json", setStateWritebackEnabledBody),
    async (c) => {
      const { enabled } = c.req.valid("json");
      const user = c.get("user");
      const now = new Date();
      await setStateWritebackEnabled(db, enabled, now);
      await record(db, {
        at: now,
        actorUserId: user.userId,
        action: "pairing_state_writeback.enabled.set",
        entity: "pairing_state_writeback_settings",
        data: { enabled },
      });
      log.info({ actorUserId: user.userId, enabled }, "Párovanie: Štart/Stop stavového writebacku");
      return c.json({ ok: true as const, enabled });
    },
  );

  // Sklad dodávateľov pre stavový writeback pri e-shope s viacerými skladmi.
  // Literálna 2-segmentová cesta, rovnaké miesto/dôvod ako `state-writeback-enabled`
  // vyššie (registrovaná PRED `:productKey`). GET vracia aj sklady z posledného
  // prijatého exportu, aby človek vybral presný názov.
  app.get("/api/pairing-review/supplier-warehouse", requireUser(db), async (c) => {
    // Sklady aj z novších ODMIETNUTÝCH exportov — po pridaní či premenovaní
    // skladu sa nový názov dá vybrať skôr, než brána export prijme.
    const [name, shape, known] = await Promise.all([getSupplierWarehouseName(db), lastAcceptedStockShape(db), knownWarehouses(db)]);
    return c.json({ name, exportShape: known.length > 0 ? "multi" : shape.kind, exportWarehouses: known });
  });

  app.put(
    "/api/pairing-review/supplier-warehouse",
    requireSameOrigin(),
    requireUser(db),
    requireRole("admin", "manazer"),
    zValidator("json", setSupplierWarehouseBody),
    async (c) => {
      const user = c.get("user");
      const now = new Date();
      const result = await saveSupplierWarehouseName(db, c.req.valid("json").name, now);
      if (!result.ok) return c.json({ error: result.error }, 400);
      await record(db, {
        at: now,
        actorUserId: user.userId,
        action: "supplier_warehouse.name.set",
        entity: "supplier_warehouse_settings",
        data: { name: result.name },
      });
      log.info({ actorUserId: user.userId, name: result.name }, "Párovanie: sklad dodávateľov nastavený");
      return c.json({ ok: true as const, name: result.name });
    },
  );

  // Rovnaké oprávnenie ako `restock-links`/`product-links` čítanie
  // (`requireUser`, žiadne rolové obmedzenie) — každý prihlásený smie vidieť
  // stav párovania.
  app.get("/api/pairing-review", requireUser(db), zValidator("query", pairingReviewQuery), async (c) =>
    c.json(await listPairingReview(db, c.req.valid("query"))),
  );

  // issue 399 — "Hľadať / opraviť" tab: jedna karta pre AKÝKOĽVEK produkt
  // (nájdený cez `GET /api/search`), nezávisle od `listPairingReview`'s
  // populácie (design komentár na tickete). `:productKey` je JEDINÝ
  // segment za prefixom (rovnaká hĺbka ako literálne `state-writeback-
  // enabled` GET vyššie, registrované PRED touto trasou — `.claude/rules/
  // http-routes.md`'s literal-pred-param pravidlo).
  app.get(
    "/api/pairing-review/:productKey",
    requireUser(db),
    zValidator("param", pairingReviewProductParam),
    async (c) => {
      const item = await getPairingReviewItem(db, c.req.valid("param").productKey);
      if (item === null) return c.json({ error: "Produkt sa nenašiel" }, 404);
      return c.json({ item });
    },
  );

  // issue 387 E6 — lazy top-8 kandidátov pre rozhodovací panel (design
  // komentár: volané AŽ pri otvorení panelu, nikdy vložené do hlavného
  // zoznamu). Rovnaké oprávnenie ako čítanie vyššie — panel smie OTVORIŤ
  // ktokoľvek prihlásený, akčné tlačidlá vnútri sa gatujú na frontende podľa
  // roly a POST nižšie ich aj tak vyžaduje.
  app.get(
    "/api/pairing-review/:productKey/candidates",
    requireUser(db),
    zValidator("param", pairingReviewProductParam),
    async (c) => c.json({ candidates: await listPairingCandidatesForProduct(db, c.req.valid("param").productKey) }),
  );

  // issue 387 E6 — rozhodnutie. Rovnaké oprávnenie ako existujúci `POST
  // /api/product-links/:productKey` (#239): `requireRole("admin","manazer")`.
  app.post(
    "/api/pairing-review/:productKey/decision",
    requireSameOrigin(),
    requireUser(db),
    requireRole("admin", "manazer"),
    zValidator("param", pairingReviewProductParam),
    zValidator("json", pairingDecisionBody),
    async (c) => {
      const { productKey } = c.req.valid("param");
      const body = c.req.valid("json");
      const user = c.get("user");
      const now = new Date();

      const result = await setPairingDecision(db, { ...body, productKey, actorUserId: user.userId, now });
      if (result === "not_found") return c.json({ error: "Produkt sa nenašiel" }, 404);
      if (result === "no_candidate") return c.json({ error: "Tento produkt nemá navrhnutého kandidáta na potvrdenie" }, 400);
      if (result === "not_multi_variant") return c.json({ error: "Tento produkt má len jednu veľkosť — rozdelenie na veľkosti nedáva zmysel" }, 400);

      log.info({ actorUserId: user.userId, productKey, status: body.status }, "rozhodnutie o párovaní produktu");
      return c.json({ ok: true as const, status: body.status });
    },
  );

  // issue 399 — "✂ Rozdeliť na veľkosti": zoznam variantov produktu s ich
  // AKTUÁLNYM per-veľkosť linkom. Rovnaké oprávnenie ako kandidáti vyššie
  // (`requireUser`, panel smie otvoriť ktokoľvek prihlásený).
  app.get(
    "/api/pairing-review/:productKey/variants",
    requireUser(db),
    zValidator("param", pairingReviewProductParam),
    async (c) => c.json({ variants: await listPairingVariantLinks(db, c.req.valid("param").productKey) }),
  );

  // Ručné značky veľkostí (rozhodnutie majiteľa 16. 12. 2026): zoznam veľkostí
  // so značkou a kusmi po skladoch (čítanie pre každého prihláseného) a
  // „Dodávateľ nemá" / „Zrušiť značku" (rovnaké oprávnenie ako rozhodnutie).
  app.get(
    "/api/pairing-review/:productKey/sizes",
    requireUser(db),
    zValidator("param", pairingReviewProductParam),
    async (c) => c.json({ sizes: await listSizeMarks(db, c.req.valid("param").productKey) }),
  );

  app.post(
    "/api/pairing-review/:productKey/size-mark",
    requireSameOrigin(),
    requireUser(db),
    requireRole("admin", "manazer"),
    zValidator("param", pairingReviewProductParam),
    zValidator("json", sizeMarkBody),
    async (c) => {
      const { productKey } = c.req.valid("param");
      const { code, mark } = c.req.valid("json");
      const user = c.get("user");
      const result = await setSizeMark(db, { productKey, code, mark, actorUserId: user.userId, now: new Date() });
      if (result === "not_found") return c.json({ error: "Veľkosť sa nenašla u tohto produktu" }, 404);
      if (result === "sale_ended") return c.json({ error: "Predaj tejto veľkosti skončil — značka sa jej nenastavuje" }, 400);
      log.info({ actorUserId: user.userId, productKey, code, mark }, "ručná značka veľkosti (Párovanie)");
      return c.json({ ok: true as const, code, mark });
    },
  );

  // issue 399 — nastavenie/vymazanie PER-VEĽKOSŤ linku (SAMOSTATNÝ zápis,
  // nezdieľanú transakciu s `.../decision` vyššie — design komentár na
  // tickete). Rovnaké oprávnenie ako rozhodnutie (`requireRole("admin",
  // "manazer")`).
  app.post(
    "/api/pairing-review/:productKey/variant-link",
    requireSameOrigin(),
    requireUser(db),
    requireRole("admin", "manazer"),
    zValidator("param", pairingReviewProductParam),
    zValidator("json", pairingVariantLinkBody),
    async (c) => {
      const { productKey } = c.req.valid("param");
      const { code, url } = c.req.valid("json");
      const user = c.get("user");
      const now = new Date();

      const result = await setPairingVariantLink(db, { productKey, code, url: url === "" ? null : url, actorUserId: user.userId, now });
      if (result === "not_found") return c.json({ error: "Variant sa nenašiel u tohto produktu" }, 404);

      log.info({ actorUserId: user.userId, productKey, code, cleared: url === null || url === "" }, "úprava per-veľkosť linku (Párovanie)");
      return c.json({ ok: true as const, code, url: url === "" ? null : url });
    },
  );
}
