import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PairingReviewSizeMarks } from "./PairingReviewSizeMarks.js";

// Ručné značky veľkostí (rozhodnutie majiteľa 16. 12. 2026): „Dodávateľ nemá"
// a „Zrušiť značku" pre jednu veľkosť; ukončená veľkosť tlačidlo nemá.

const { fetchPairingSizeMarks, sendPairingSizeMark } = vi.hoisted(() => ({
  fetchPairingSizeMarks: vi.fn(),
  sendPairingSizeMark: vi.fn(),
}));

vi.mock("../pairingReviewApi.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pairingReviewApi.js")>();
  return { ...actual, fetchPairingSizeMarks, sendPairingSizeMark };
});

const SIZE = { marked: false, markPending: false, markedInShoptet: false, saleEnded: false, productDecision: null, stockByWarehouse: { "Predajňa": 0, "Dodávatelia": 1000 }, stock: 1000 };
const SIZES = [
  { ...SIZE, code: "P/L", sizeLabel: "L" },
  { ...SIZE, code: "P/XL", sizeLabel: "XL", marked: true, markPending: true },
  { ...SIZE, code: "P/XXL", sizeLabel: "XXL", saleEnded: true, stockByWarehouse: null, stock: 0 },
  { ...SIZE, code: "P/S", sizeLabel: "S", marked: true, markedInShoptet: true, stockByWarehouse: { "Predajňa": 0, "Dodávatelia": 0 }, stock: 0 },
];

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("rozbalenie načíta veľkosti; „Dodávateľ nemá“ a „Zrušiť značku“ odošlú značku a zoznam sa obnoví; ukončená veľkosť tlačidlo nemá", async () => {
  fetchPairingSizeMarks.mockResolvedValue(SIZES);
  sendPairingSizeMark.mockResolvedValue(undefined);
  render(<PairingReviewSizeMarks productKey="P" decisionStatus={null} onSessionExpired={() => {}} />);

  expect(fetchPairingSizeMarks).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("pairing-review-sizes-toggle-P"));
  await screen.findByTestId("pairing-review-size-P/L");

  expect(screen.getByTestId("pairing-review-size-status-P/XL").textContent).toContain("čaká na zápis");
  expect(screen.getByTestId("pairing-review-size-status-P/XXL").textContent).toContain("Predaj skončil");
  expect(screen.getByTestId("pairing-review-size-status-P/L").textContent).toBe("automatika");
  // Ručne vypnutá v Shoptete (nie tlačidlom v appke).
  expect(screen.getByTestId("pairing-review-size-status-P/S").textContent).toBe("✋ Vypnutá v Shoptete");
  expect(screen.getByTestId("pairing-review-size-clear-P/S")).toBeTruthy();
  expect(screen.queryByTestId("pairing-review-size-off-P/XXL")).toBeNull();
  expect(screen.queryByTestId("pairing-review-size-clear-P/XXL")).toBeNull();
  expect(screen.queryByTestId("pairing-review-size-off-P/XL")).toBeNull();

  fireEvent.click(screen.getByTestId("pairing-review-size-off-P/L"));
  await waitFor(() => {
    expect(sendPairingSizeMark).toHaveBeenCalledWith("P", "P/L", "off");
  });
  fireEvent.click(screen.getByTestId("pairing-review-size-clear-P/XL"));
  await waitFor(() => {
    expect(sendPairingSizeMark).toHaveBeenCalledWith("P", "P/XL", "clear");
  });
  await waitFor(() => {
    expect(fetchPairingSizeMarks).toHaveBeenCalledTimes(3);
  });
});

it("chyba servera pri značke sa ukáže ako hláška", async () => {
  fetchPairingSizeMarks.mockResolvedValue(SIZES);
  sendPairingSizeMark.mockRejectedValue(new Error("Predaj tejto veľkosti skončil — značka sa jej nenastavuje"));
  render(<PairingReviewSizeMarks productKey="P" decisionStatus={null} onSessionExpired={() => {}} />);

  fireEvent.click(screen.getByTestId("pairing-review-sizes-toggle-P"));
  fireEvent.click(await screen.findByTestId("pairing-review-size-off-P/L"));
  expect((await screen.findByRole("alert")).textContent).toContain("Predaj tejto veľkosti skončil");
});

// Recenzia 3, nález 5: veľkosť produktu s rozhodnutím Párovania nie je „automatika“;
// značka sa pri nej nedá zrušiť (automatike ju vráti až zrušenie rozhodnutia).
it("veľkosť produktu s rozhodnutím „Dodávateľ nemá skladom“ alebo „Predaj skončil“ ukáže, že ju riadi rozhodnutie produktu, bez „Zrušiť značku“", async () => {
  fetchPairingSizeMarks.mockResolvedValueOnce([
    { ...SIZE, code: "U/L", sizeLabel: "L", productDecision: "unavailable" },
    { ...SIZE, code: "U/XL", sizeLabel: "XL", productDecision: "unavailable", marked: true },
  ]);
  render(<PairingReviewSizeMarks productKey="U" decisionStatus="unavailable" onSessionExpired={() => {}} />);
  fireEvent.click(screen.getByTestId("pairing-review-sizes-toggle-U"));
  expect((await screen.findByTestId("pairing-review-size-status-U/L")).textContent).toBe("📦 Riadi rozhodnutie produktu „Dodávateľ nemá skladom“");
  expect(screen.getByTestId("pairing-review-size-status-U/XL").textContent).toBe("✋ Dodávateľ nemá");
  expect(screen.queryByTestId("pairing-review-size-clear-U/XL")).toBeNull();
  cleanup();

  fetchPairingSizeMarks.mockResolvedValueOnce([{ ...SIZE, code: "D/L", sizeLabel: "L", productDecision: "discontinued" }]);
  render(<PairingReviewSizeMarks productKey="D" decisionStatus="discontinued" onSessionExpired={() => {}} />);
  fireEvent.click(screen.getByTestId("pairing-review-sizes-toggle-D"));
  expect((await screen.findByTestId("pairing-review-size-status-D/L")).textContent).toBe("🚫 Riadi rozhodnutie produktu „Predaj skončil“");
});

// Recenzia 4: zmena rozhodnutia produktu (Predaj skončil, Zrušiť značku) mení, kto veľkosti riadi.
it("otvorený zoznam veľkostí sa po zmene rozhodnutia produktu načíta znova", async () => {
  fetchPairingSizeMarks.mockResolvedValueOnce([{ ...SIZE, code: "R/L", sizeLabel: "L" }]);
  const { rerender } = render(<PairingReviewSizeMarks productKey="R" decisionStatus={null} onSessionExpired={() => {}} />);
  fireEvent.click(screen.getByTestId("pairing-review-sizes-toggle-R"));
  expect((await screen.findByTestId("pairing-review-size-status-R/L")).textContent).toBe("automatika");

  fetchPairingSizeMarks.mockResolvedValueOnce([{ ...SIZE, code: "R/L", sizeLabel: "L", productDecision: "discontinued" }]);
  rerender(<PairingReviewSizeMarks productKey="R" decisionStatus="discontinued" onSessionExpired={() => {}} />);
  await waitFor(() => {
    expect(screen.getByTestId("pairing-review-size-status-R/L").textContent).toBe("🚫 Riadi rozhodnutie produktu „Predaj skončil“");
  });
  expect(fetchPairingSizeMarks).toHaveBeenCalledTimes(2);
});
