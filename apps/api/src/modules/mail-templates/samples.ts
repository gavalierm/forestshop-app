import { desc, isNotNull } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { orders, products, variants } from "../../db/schema.js";
import { log } from "../../logger.js";
import { listReplacementLinksByVariant } from "../nedostupne/replacement-links.js";
import { resolveReplacementProducts, type ResolvedReplacementProduct } from "../nedostupne/resolve-products.js";
import { itemsWord } from "../orders/pluralize.js";
import { trackingLink } from "../posta-uncollected/constants.js";
import { textValue } from "./context.js";
import { exampleContext, type MailTemplateKey } from "./registry.js";
import type { TemplateContext, TemplateValue } from "./render.js";

// issue 192, ticket: "Náhľad na skutočných dátach ešte pri úprave". Náhľad sa
// preto neskladá z vymyslených hodnôt, ale z toho, čo appka reálne má —
// posledná objednávka, skutočný názov tovaru, skutočné číslo zásielky.
// Keď sa vzorka nenájde (prázdna databáza, čerstvé nasadenie), použijú sa
// ukážkové hodnoty z registra: náhľad musí fungovať VŽDY, nikdy nesmie
// spadnúť na chýbajúcich dátach.

async function latestOrder(db: Database): Promise<{ customerName: string; code: string; packageNumber: string | null } | null> {
  const [row] = await db
    .select({ customerName: orders.customerName, code: orders.externalOrderId, packageNumber: orders.packageNumber })
    .from(orders)
    .orderBy(desc(orders.placedAt))
    .limit(1);
  return row ?? null;
}

async function latestOrderWithPackage(db: Database): Promise<{ customerName: string; code: string; packageNumber: string } | null> {
  const [row] = await db
    .select({ customerName: orders.customerName, code: orders.externalOrderId, packageNumber: orders.packageNumber })
    .from(orders)
    .where(isNotNull(orders.packageNumber))
    .orderBy(desc(orders.placedAt))
    .limit(1);
  return row?.packageNumber == null ? null : { customerName: row.customerName, code: row.code, packageNumber: row.packageNumber };
}

async function productSample(db: Database): Promise<{ name: string; code: string } | null> {
  const [row] = await db.select({ name: variants.name, code: variants.code }).from(variants).limit(1);
  return row ?? null;
}

// issue 238: vzorka pre "zoznam_nahrad" teraz vychádza z majiteľových
// RUČNE vložených odkazov (`nedostupne_replacement_link`), nie z pôvodného
// automatického `product.relatedCodes` návrhu — ten istý variant, ktorého
// meno použije `nazov_tovaru` vyššie. issue 347: náhľad dostáva TÚ ISTÚ
// dohľadanú kartu (názov/obrázok/cena), akú uvidí zákazník — inak by náhľad
// v editore šablóny ukazoval holé odkazy, kým skutočný e-mail už karty.
async function replacementProductSample(db: Database, variantCode: string): Promise<readonly ResolvedReplacementProduct[]> {
  const map = await listReplacementLinksByVariant(db, [variantCode]);
  const urls = (map.get(variantCode) ?? []).map((link) => link.url);
  return resolveReplacementProducts(db, urls);
}

async function supplierSample(db: Database): Promise<string | null> {
  const [row] = await db.select({ supplier: products.supplier }).from(products).where(isNotNull(products.supplier)).limit(1);
  return row?.supplier ?? null;
}

/** Kontext pre náhľad — ukážkové hodnoty prekryté skutočnými dátami, ak sa
 * nejaké nájdu. Nikdy nevyhodí: pri akejkoľvek chybe dopytu ostanú ukážkové
 * hodnoty a náhľad ďalej funguje. */
export async function previewContext(db: Database, key: MailTemplateKey): Promise<TemplateContext> {
  const ctx: Record<string, TemplateValue> = exampleContext(key);
  try {
    if (key === "order_reminder") {
      const order = await latestOrder(db);
      if (order !== null) {
        ctx["meno_zakaznika"] = textValue(order.customerName);
        ctx["cislo_objednavky"] = textValue(order.code);
      }
    } else if (key === "nedostupne" || key === "nedostupne_alternativa") {
      const order = await latestOrder(db);
      if (order !== null) {
        ctx["meno_zakaznika"] = textValue(order.customerName);
        ctx["cislo_objednavky"] = textValue(order.code);
      }
      if (key === "nedostupne_alternativa") {
        const product = await productSample(db);
        if (product !== null) {
          ctx["nazov_tovaru"] = textValue(product.name);
          const products = await replacementProductSample(db, product.code);
          if (products.length > 0) {
            ctx["zoznam_nahrad"] = {
              kind: "list",
              textPrefix: "- ",
              items: products.map((p) => ({
                label: p.label,
                url: p.url,
                ...(p.imageUrl !== undefined ? { imageUrl: p.imageUrl } : {}),
                ...(p.priceText !== undefined ? { priceText: p.priceText } : {}),
              })),
            };
          }
        }
      }
    } else if (key.startsWith("posta_")) {
      const shipment = await latestOrderWithPackage(db);
      if (shipment !== null) {
        ctx["meno_zakaznika"] = textValue(shipment.customerName);
        ctx["cislo_objednavky"] = textValue(shipment.code);
        ctx["cislo_zasielky"] = textValue(shipment.packageNumber);
        ctx["odkaz_sledovanie"] = { kind: "link", url: trackingLink(shipment.packageNumber), label: trackingLink(shipment.packageNumber) };
      }
    } else {
      const supplier = await supplierSample(db);
      if (supplier !== null) ctx["dodavatel"] = textValue(supplier);
      const product = await productSample(db);
      if (product !== null) {
        ctx["pocet_poloziek"] = textValue("1");
        ctx["slovo_poloziek"] = textValue(itemsWord(1));
        ctx["zoznam_poloziek"] = { kind: "list", items: [{ label: `${product.name} | 1 ks` }] };
      }
    }
  } catch (error) {
    // Náhľad je pomocná funkcia — chýbajúca vzorka nikdy nesmie zhodiť
    // obrazovku, na ktorej majiteľ upravuje text.
    log.warn({ key, rawErrorMessage: error instanceof Error ? error.message : String(error) }, "náhľad e-mailu: vzorku skutočných dát sa nepodarilo načítať");
  }
  return ctx;
}
