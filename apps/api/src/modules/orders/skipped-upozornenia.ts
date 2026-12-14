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

/**
 * Žiadna nevybavená objednávka nesmie z „Na objednanie" zmiznúť potichu (issue
 * 611, rozhodnutie majiteľa). Všetko, čo import vynechal, ide do JEDNEJ karty:
 * neznámy kód, nečitateľná položka aj objednávka bez jediného produktu.
 * „Nevybavená" = ten istý nastaviteľný zoznam stavov, aký používa „Na
 * objednanie". Keď už nič nechýba, karta sa sama zatvorí.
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
  const open = missing.filter((m) => openStatuses.has(parsed.statusByCode.get(m.code) ?? ""));
  if (open.length === 0) {
    await autoResolveByDedupKey(tx, SKIPPED_ITEMS_DEDUP_KEY, now);
    return;
  }
  const count = open.length;
  const few = count > 1 && count < 5;
  await upsertUpozornenie(tx, {
    type: "import_shoptet",
    source: "appka",
    title: `V Na objednanie ${few ? "chýbajú" : "chýba"} ${String(count)} ${count === 1 ? "položka" : few ? "položky" : "položiek"}`,
    details: [
      "Tieto nevybavené objednávky treba skontrolovať v Shoptete:",
      ...open.map((m) => `Objednávka ${m.code}: ${m.text}`),
    ].join("\n"),
    dedupKey: SKIPPED_ITEMS_DEDUP_KEY,
    now,
  });
}
