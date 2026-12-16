import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SupplierOpenOrders } from "./ordersApi.js";
import { useOrderLinesBoard } from "./useOrderLinesBoard.js";

// Flaky e2e „uzavretá objednávka sa v 'Na objednanie' neukáže…" (main CI
// 49853530499): zoznam sa po uložení nastavenia načíta znova, ale pomalšia
// odpoveď STARŠIEHO načítania dorazila až po nej a vrátila starý zoznam.
afterEach(cleanup);

const skupina = (supplier: string): readonly SupplierOpenOrders[] => [{ supplier, lines: [] } as unknown as SupplierOpenOrders];

function odlozena<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function priprav() {
  const prve = odlozena<readonly SupplierOpenOrders[]>();
  const druhe = odlozena<readonly SupplierOpenOrders[]>();
  const fetchLines = vi.fn().mockReturnValueOnce(prve.promise).mockReturnValueOnce(druhe.promise);
  const onSessionExpired = vi.fn();
  const { result } = renderHook(() => useOrderLinesBoard({ fetchLines, onSessionExpired, canChangeState: true }));
  return { prve, druhe, fetchLines, result };
}

it("pomalšia odpoveď staršieho načítania neprepíše novší zoznam", async () => {
  const { prve, druhe, fetchLines, result } = priprav();
  act(() => {
    result.current.load();
  });
  expect(fetchLines).toHaveBeenCalledTimes(2);

  await act(async () => {
    druhe.resolve(skupina("NOVY"));
    await druhe.promise;
  });
  expect(result.current.suppliers.map((s) => s.supplier)).toEqual(["NOVY"]);

  await act(async () => {
    prve.resolve(skupina("STARY"));
    await prve.promise;
  });
  expect(result.current.suppliers.map((s) => s.supplier)).toEqual(["NOVY"]);
});

it("chyba staršieho načítania neukáže hlášku nad novším zoznamom", async () => {
  const { prve, druhe, result } = priprav();
  act(() => {
    result.current.load();
  });
  await act(async () => {
    druhe.resolve(skupina("NOVY"));
    await druhe.promise;
  });
  await act(async () => {
    prve.reject(new Error("sieť"));
    await prve.promise.catch(() => undefined);
  });
  expect(result.current.error).toBe("");
});
