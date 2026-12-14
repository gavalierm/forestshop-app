import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ImportProblemsBanner } from "./ImportProblemsBanner.js";

const { fetchImportProblems } = vi.hoisted(() => ({ fetchImportProblems: vi.fn() }));
vi.mock("../importProblemsApi.js", () => ({ fetchImportProblems }));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

const onSessionExpired = vi.fn();
const flush = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

it("bez problému nevykreslí nič, po minúte problém ukáže a po odstránení zmizne", async () => {
  fetchImportProblems.mockResolvedValueOnce([]);
  render(<ImportProblemsBanner onSessionExpired={onSessionExpired} />);
  await flush();
  expect(screen.queryByTestId("import-problems")).toBeNull();

  fetchImportProblems.mockResolvedValueOnce([{ title: "V Na objednanie chýba 1 položka", details: "Skontrolujte:\nObjednávka 20262753: kód 18566/L" }]);
  await flush(60_000);
  const banner = screen.getByTestId("import-problems");
  expect(banner.textContent).toContain("V Na objednanie chýba 1 položka");
  expect(banner.textContent).toContain("Objednávka 20262753: kód 18566/L");
  expect(screen.queryByRole("button")).toBeNull();

  fetchImportProblems.mockResolvedValueOnce([]);
  await flush(60_000);
  expect(screen.queryByTestId("import-problems")).toBeNull();
});

it("výpadok siete nezhasne už zobrazený problém", async () => {
  fetchImportProblems.mockResolvedValueOnce([{ title: "Chyba importu", details: "" }]);
  render(<ImportProblemsBanner onSessionExpired={onSessionExpired} />);
  await flush();
  fetchImportProblems.mockRejectedValueOnce(new Error("network"));
  await flush(60_000);
  expect(screen.getByTestId("import-problems").textContent).toContain("Chyba importu");
});

it("tri neúspešné kontroly po sebe rozsvietia pruh, že server neodpovedá; úspešná ho zhasne", async () => {
  fetchImportProblems.mockRejectedValue(new Error("network"));
  render(<ImportProblemsBanner onSessionExpired={onSessionExpired} />);
  await flush();
  await flush(60_000);
  expect(screen.queryByTestId("import-problems")).toBeNull();
  await flush(60_000);
  expect(screen.getByTestId("import-problems").textContent).toContain("Server appky neodpovedá");

  fetchImportProblems.mockResolvedValue([]);
  await flush(60_000);
  expect(screen.queryByTestId("import-problems")).toBeNull();
});

it("vypršané prihlásenie (null) odovzdá appke, aby ukázala prihlásenie", async () => {
  fetchImportProblems.mockResolvedValueOnce(null);
  render(<ImportProblemsBanner onSessionExpired={onSessionExpired} />);
  await flush();
  expect(onSessionExpired).toHaveBeenCalledTimes(1);
});
