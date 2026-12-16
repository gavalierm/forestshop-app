import { count, eq, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { pairingCandidateSets, pairingDecisions, products, variants } from "../../db/schema.js";
import { record } from "../audit/service.js";
import { upsertProductSupplierLink, type UpsertExecutor } from "../orders/supplier-link-assignment.js";
import { closeProductDecisionCards, revertPairingDecisionRow } from "../upozornenia/service.js";

// issue 387 E6 — "Eshop → Párovanie": aplikácia ČLOVEKOVHO rozhodnutia.
// Design komentár na tickete (issue 387 E6) — guard proti súbežnému prepisu
// je "posledný zápis vyhráva" (`onConflictDoUpdate`, atomický v Postgrese,
// rovnaký vzor ako `upsertProductSupplierLink` samo), NIE optimistický
// zámok — konflikt sa zaznamenáva SPÄTNE cez audit (`previousStatus`/
// `previousUrl`), nikdy sa mu nepredchádza zamykaním.

export type PairingDecisionStatus = "good" | "manual" | "unavailable" | "discontinued" | "split";

interface BaseInput {
  readonly productKey: string;
  readonly actorUserId: string;
  readonly now: Date;
}

// Diskriminovaná únia presne podľa design komentára: `good` (server SÁM
// dohľadá `chosenUrl` z `pairing_candidate_set` — nikdy sa nedôveruje
// klientom poslanej URL pre "AI kandidáta"), `manual` (klient POSIELA URL —
// vybraný kandidát ALEBO ručne vpísaná adresa, zod validácia na HTTP hranici
// rovnaká ako `product-links`), `unavailable`/`discontinued` (žiadna URL),
// `revert` (DELETE riadku).
//
// issue 399 — `split` (žiadna URL, rovnaký tvar ako `unavailable`/
// `discontinued`): manažér už nastavil per-veľkosť linky cez
// `POST .../variant-link` (`variant-links.ts`, samostatná zápisová cesta,
// NEZDIEĽANÁ transakcia — per-veľkosť riadky sa ukladajú NEZÁVISLE, jeden
// po druhom, PRED týmto rozhodnutím) — toto len OZNAČÍ produkt ako
// rozdelený/zrevidovaný. Design komentár na tickete, sekcia "Prístup 1".
export type SetPairingDecisionInput =
  | (BaseInput & { readonly status: "good" })
  | (BaseInput & { readonly status: "manual"; readonly url: string })
  | (BaseInput & { readonly status: "unavailable" })
  | (BaseInput & { readonly status: "discontinued" })
  | (BaseInput & { readonly status: "split" })
  | (BaseInput & { readonly status: "revert" });

export type SetPairingDecisionResult = "ok" | "not_found" | "no_candidate" | "not_multi_variant";

interface UpsertDecisionRowInput {
  readonly productKey: string;
  readonly status: PairingDecisionStatus;
  readonly url: string | null;
  readonly actorUserId: string;
  readonly now: Date;
}

// Zdieľané jadro pre KAŽDÝ neprázdny (non-revert) zápis nižšie — upsert
// `pairing_decision` riadku + auditný záznam nesúci PREDOŠLÚ hodnotu (rovnaký
// princíp ako `upsertProductSupplierLink`'s vlastný audit). `state_synced_at`
// sa VŽDY nuluje — predošlý sync (ak nejaký existoval) sa týkal STARÉHO
// stavu, E7 ho musí zistiť/odoslať odznova. Zmena z „Dodávateľ nemá skladom"
// / „Predaj skončil" zatvorí karty produktu (`closeProductDecisionCards`).
async function upsertPairingDecisionRow(tx: UpsertExecutor & Pick<Database, "update">, input: UpsertDecisionRowInput): Promise<void> {
  const [previous] = await tx
    .select({ status: pairingDecisions.status, url: pairingDecisions.url })
    .from(pairingDecisions)
    .where(eq(pairingDecisions.productKey, input.productKey))
    .limit(1);

  await tx
    .insert(pairingDecisions)
    .values({
      productKey: input.productKey,
      status: input.status,
      url: input.url,
      decidedBy: input.actorUserId,
      decidedAt: input.now,
      updatedAt: input.now,
      stateSyncedAt: null,
    })
    .onConflictDoUpdate({
      target: pairingDecisions.productKey,
      set: {
        status: input.status,
        url: input.url,
        decidedBy: input.actorUserId,
        decidedAt: input.now,
        // Opakované uloženie toho istého rozhodnutia (rovnaký stav aj odkaz)
        // `updatedAt` neposunie: označuje poslednú ZMENU rozhodnutia, od ktorej
        // `completeSaleEndedShopStockCards` hľadá kartu čakania na doprodanie.
        // `stateSyncedAt: null` stavový zápis aj tak zopakuje.
        updatedAt: sql`case when ${pairingDecisions.status} = excluded.status and ${pairingDecisions.url} is not distinct from excluded.url then ${pairingDecisions.updatedAt} else excluded.updated_at end`,
        stateSyncedAt: null,
      },
    });
  await closeProductDecisionCards(tx, { productKey: input.productKey, previousStatus: previous?.status ?? null, nextStatus: input.status, now: input.now });

  await record(tx, {
    at: input.now,
    actorUserId: input.actorUserId,
    action: "pairing_decision.changed",
    entity: "pairing_decision",
    entityId: input.productKey,
    data: {
      productKey: input.productKey,
      previousStatus: previous?.status ?? null,
      previousUrl: previous?.url ?? null,
      newStatus: input.status,
      newUrl: input.url,
    },
  });
}

export async function setPairingDecision(db: Database, input: SetPairingDecisionInput): Promise<SetPairingDecisionResult> {
  return db.transaction(async (tx) => {
    if (input.status === "revert") {
      await revertPairingDecisionRow(tx, input);
      return "ok";
    }

    if (input.status === "good") {
      const [set] = await tx
        .select({ chosenUrl: pairingCandidateSets.chosenUrl })
        .from(pairingCandidateSets)
        .where(eq(pairingCandidateSets.productKey, input.productKey))
        .limit(1);
      if (set === undefined) return "not_found";
      // Obranná kontrola — frontend zobrazuje "✓ Dobré" LEN keď karta má
      // `chosenCandidate` (`chosenUrl !== null`), ale server nikdy nedôveruje
      // klientovmu UI stavu.
      if (set.chosenUrl === null) return "no_candidate";

      await upsertProductSupplierLink(tx, {
        productKey: input.productKey,
        url: set.chosenUrl,
        actorUserId: input.actorUserId,
        now: input.now,
        lineId: null,
      });
      await upsertPairingDecisionRow(tx, {
        productKey: input.productKey,
        status: "good",
        url: set.chosenUrl,
        actorUserId: input.actorUserId,
        now: input.now,
      });
      return "ok";
    }

    if (input.status === "manual") {
      const [product] = await tx.select({ key: products.key }).from(products).where(eq(products.key, input.productKey)).limit(1);
      if (product === undefined) return "not_found";

      await upsertProductSupplierLink(tx, {
        productKey: input.productKey,
        url: input.url,
        actorUserId: input.actorUserId,
        now: input.now,
        lineId: null,
      });
      await upsertPairingDecisionRow(tx, {
        productKey: input.productKey,
        status: "manual",
        url: input.url,
        actorUserId: input.actorUserId,
        now: input.now,
      });
      return "ok";
    }

    // "unavailable" | "discontinued" | "split" — žiadna URL, žiadny
    // link-override zápis (issue 399: split's per-veľkosť linky žijú v
    // `pairingVariantLinks`, zapísané samostatne cez `variant-links.ts`).
    const [product] = await tx.select({ key: products.key }).from(products).where(eq(products.key, input.productKey)).limit(1);
    if (product === undefined) return "not_found";

    // issue 399 (review finding, #423 self-review) — obranná kontrola:
    // frontend zobrazuje "✂ Rozdeliť na veľkosti" LEN pri `variantCount >
    // 1` (`PairingReviewCard.tsx`), ale server nikdy nedôveruje klientovmu
    // UI stavu (rovnaký princíp ako "good"'s `chosenUrl === null` kontrola
    // vyššie) — priame API volanie nesmie označiť jednovariantný produkt
    // ako "split".
    if (input.status === "split") {
      const [variantCountRow] = await tx.select({ n: count() }).from(variants).where(eq(variants.productKey, input.productKey));
      if ((variantCountRow?.n ?? 0) <= 1) return "not_multi_variant";
    }

    await upsertPairingDecisionRow(tx, {
      productKey: input.productKey,
      status: input.status,
      url: null,
      actorUserId: input.actorUserId,
      now: input.now,
    });
    return "ok";
  });
}
