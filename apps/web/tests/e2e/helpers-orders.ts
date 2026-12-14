import type { Page } from "@playwright/test";

interface OpenOrdersBody {
  readonly suppliers: { readonly supplier: string; lines: { ordered: boolean }[] }[];
}

/**
 * Skutočnú odpoveď servera upraví tak, že všetky riadky dodávateľa sú
 * odškrtnuté. Len pre testy ZOBRAZENIA: odškrtnutie v zdieľanej databáze by
 * sa bilo s testom v `orders.spec.ts`, ktorý ten istý riadok naozaj prepína.
 */
export async function odskrtniDodavatela(page: Page, supplier: string): Promise<void> {
  await page.route("**/api/orders/open", async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const body = (await response.json()) as OpenOrdersBody;
    for (const group of body.suppliers) {
      if (group.supplier === supplier) group.lines = group.lines.map((l) => ({ ...l, ordered: true }));
    }
    await route.fulfill({ response, json: body });
  });
}

/** Zbiera chyby a varovania konzoly; test na konci overí, že je pole prázdne. */
export function zbierajChybyKonzoly(page: Page): readonly string[] {
  const chyby: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") chyby.push(m.text());
  });
  page.on("pageerror", (e) => {
    chyby.push(e.message);
  });
  return chyby;
}
