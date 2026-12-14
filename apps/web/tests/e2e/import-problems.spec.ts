import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";

const E2E_HESLO = "e2e-test-heslo"; // účet existuje len v testovacej databáze
const E2E_UPOZORNENIA_EMAIL = "e2e-upozornenia@forestshop.sk"; // musí sa zhodovať s hodnotou v scripts/e2e-setup.ts

function importProblem(mode: "on" | "off"): void {
  execFileSync("pnpm", ["exec", "tsx", "../../scripts/e2e-import-problem.ts", mode], { stdio: "inherit" });
}

test.afterEach(() => {
  importProblem("off");
});

// issue 611 (majiteľ: „nikde nesvietilo na webe veľké červené"): keď sa
// objednávky nenačítavajú, svieti to hore na KAŽDEJ obrazovke, nie len v
// Upozorneniach, a po náprave to samo zmizne.
test("červený pruh svieti na každej obrazovke a po náprave zmizne, konzola je čistá", async ({ page }) => {
  const chyby: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") chyby.push(m.text());
  });
  page.on("pageerror", (e) => {
    chyby.push(e.message);
  });
  importProblem("on");

  await page.goto("/?tab=orders");
  await page.getByLabel("E-mail").fill(E2E_UPOZORNENIA_EMAIL);
  await page.getByLabel("Heslo").fill(E2E_HESLO);
  await page.getByRole("button", { name: "Prihlásiť sa" }).click();

  const banner = page.getByTestId("import-problems");
  await expect(banner).toContainText("Automatické načítavanie objednávok stojí");
  await expect(banner).toBeInViewport();
  await expect(banner).toHaveCSS("background-color", "rgb(179, 38, 30)");

  await page.goto("/?tab=upozornenia");
  await expect(page.getByRole("heading", { name: "Upozornenia" })).toBeVisible();
  await expect(banner).toBeInViewport();

  importProblem("off");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Upozornenia" })).toBeVisible();
  await expect(banner).toHaveCount(0);
  expect(chyby).toEqual([]);
});
