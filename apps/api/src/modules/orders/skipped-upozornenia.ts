import { and, eq, isNull } from "drizzle-orm";
import { upozornenie } from "../../db/schema.js";
import { autoResolveByDedupKey, upsertUpozornenie, type UpozornenieExecutor } from "../upozornenia/service.js";
import type { ParsedOrdersExport } from "./ingest-materialize.js";
import { listOpenStatusNames } from "./open-statuses.js";
import type { OrderRowIssue } from "./parser.js";

export const SKIPPED_ITEMS_DEDUP_KEY = "objednavky-vynechane-polozky";

export interface SkippedOrderItem {
  readonly externalOrderId: string;
  readonly variantCode: string;
}

function issueText(issue: OrderRowIssue): string {
  switch (issue.kind) {
    case "empty_item_code":
      return `položka bez kódu (${issue.detail["itemName"] ?? ""})`;
    case "invalid_quantity":
      return `neplatné množstvo (${issue.detail["itemAmount"] ?? ""})`;
    default:
      return "položka sa nedala prečítať";
  }
}

const NO_ORDER_CODE = "(bez čísla)";
const LINE_RE = /^Objednávka (\S+): /;

/**
 * Žiadna nevybavená objednávka nesmie z „Na objednanie" zmiznúť potichu (issue
 * 611, rozhodnutie majiteľa). Všetko, čo import vynechal, ide do JEDNEJ karty:
 * neznámy kód, nečitateľná položka aj objednávka bez jediného produktu.
 * „Nevybavená" = ten istý nastaviteľný zoznam stavov, aký používa „Na
 * objednanie"; neznámy/prázdny stav sa počíta tiež (radšej zbytočný riadok než
 * skrytá objednávka).
 *
 * - Pribudla nová chýbajúca objednávka → karta sa vráti z odloženia a je znova
 *   nevidená, inak by ju odloženie kvôli inej objednávke skrylo.
 * - Objednávka už nie je v exporte (vypadla z okna) → jej riadok ostáva, kým
 *   kartu nevybaví človek; appka nevie, či sa vyriešila.
 * - Nič nechýba → karta sa sama zatvorí.
 */
export async function applySkippedItemsUpozornenie(options: {
  readonly tx: UpozornenieExecutor;
  readonly skippedItems: readonly SkippedOrderItem[];
  readonly parsed: Pick<ParsedOrdersExport, "issues" | "orderInfo" | "statusByCode">;
  readonly now: Date;
}): Promise<void> {
  const { tx, skippedItems, parsed, now } = options;
  const openStatuses = new Set(await listOpenStatusNames(tx));
  const missing: { readonly code: string; readonly text: string }[] = [
    ...skippedItems.map((item) => ({ code: item.externalOrderId, text: `kód ${item.variantCode}` })),
    ...parsed.issues.map((issue) => ({ code: issue.orderCode, text: issueText(issue) })),
  ];
  const explained = new Set(missing.map((m) => m.code));
  for (const code of parsed.statusByCode.keys()) {
    if (!parsed.orderInfo.has(code) && !explained.has(code)) missing.push({ code, text: "bez produktu" });
  }
  const current = missing
    .filter((m) => {
      const status = parsed.statusByCode.get(m.code) ?? "";
      return status === "" || openStatuses.has(status);
    })
    .map((m) => `Objednávka ${m.code === "" ? NO_ORDER_CODE : m.code}: ${m.text}`);

  const openCard = and(eq(upozornenie.dedupKey, SKIPPED_ITEMS_DEDUP_KEY), isNull(upozornenie.resolvedAt));
  const [previous] = await tx.select({ details: upozornenie.details }).from(upozornenie).where(openCard).limit(1);
  const previousLines = previous?.details.split("\n") ?? [];
  const droppedOut = previousLines.filter((line) => {
    const code = LINE_RE.exec(line)?.[1];
    return code !== undefined && !parsed.statusByCode.has(code);
  });

  const lines = [...new Set([...current, ...droppedOut])];
  if (lines.length === 0) {
    await autoResolveByDedupKey(tx, SKIPPED_ITEMS_DEDUP_KEY, now);
    return;
  }
  const count = lines.length;
  const few = count > 1 && count < 5;
  await upsertUpozornenie(tx, {
    type: "import_shoptet",
    source: "appka",
    title: `V Na objednanie ${few ? "chýbajú" : "chýba"} ${String(count)} ${count === 1 ? "položka" : few ? "položky" : "položiek"}`,
    details: ["Tieto nevybavené objednávky treba skontrolovať v Shoptete:", ...lines].join("\n"),
    dedupKey: SKIPPED_ITEMS_DEDUP_KEY,
    now,
  });
  if (previous !== undefined && current.some((line) => !previousLines.includes(line))) {
    await tx.update(upozornenie).set({ postponedUntil: null, seenAt: null }).where(openCard);
  }
}
