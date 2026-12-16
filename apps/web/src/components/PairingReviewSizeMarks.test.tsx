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

const SIZES = [
  { code: "P/L", sizeLabel: "L", marked: false, markPending: false, saleEnded: false, stockByWarehouse: { "Predajňa": 0, "Dodávatelia": 1000 }, stock: 1000 },
  { code: "P/XL", sizeLabel: "XL", marked: true, markPending: true, saleEnded: false, stockByWarehouse: { "Predajňa": 0, "Dodávatelia": 1000 }, stock: 1000 },
  { code: "P/XXL", sizeLabel: "XXL", marked: false, markPending: false, saleEnded: true, stockByWarehouse: null, stock: 0 },
];

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("rozbalenie načíta veľkosti; „Dodávateľ nemá“ a „Zrušiť značku“ odošlú značku a zoznam sa obnoví; ukončená veľkosť tlačidlo nemá", async () => {
  fetchPairingSizeMarks.mockResolvedValue(SIZES);
  sendPairingSizeMark.mockResolvedValue(undefined);
  render(<PairingReviewSizeMarks productKey="P" onSessionExpired={() => {}} />);

  expect(fetchPairingSizeMarks).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("pairing-review-sizes-toggle-P"));
  await screen.findByTestId("pairing-review-size-P/L");

  expect(screen.getByTestId("pairing-review-size-status-P/XL").textContent).toContain("čaká na zápis");
  expect(screen.getByTestId("pairing-review-size-status-P/XXL").textContent).toContain("Predaj skončil");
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
  render(<PairingReviewSizeMarks productKey="P" onSessionExpired={() => {}} />);

  fireEvent.click(screen.getByTestId("pairing-review-sizes-toggle-P"));
  fireEvent.click(await screen.findByTestId("pairing-review-size-off-P/L"));
  expect((await screen.findByRole("alert")).textContent).toContain("Predaj tejto veľkosti skončil");
});
