import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { OrdersToolbar } from "./OrdersToolbar.js";
import type { OrderLine, SupplierOpenOrders } from "../ordersApi.js";

afterEach(() => {
  cleanup();
});

const makeLine = (overrides: Partial<OrderLine> = {}): OrderLine => ({
  lineId: overrides.lineId ?? "l1",
  orderId: "o1",
  externalOrderId: "1001",
  customerName: "Zákazník",
  comment: null,
  remark: null,
  shopRemark: null,
  adminUrl: "https://www.forestshop.sk/admin/vyhladavanie/?string=1001&src=orders",
  placedAt: "2026-07-01T00:00:00.000Z",
  variantCode: "A-1",
  variantName: "Produkt",
  sizeLabel: null,
  quantity: 1,
  state: "objednane",
  ordered: false,
  supplierUrl: null,
  supplierNote: null,
  externalCode: null,
  supplierAssignable: false,
  manualSupplierOverride: null,
  customerOpenOrderCount: 0,
  ourUrl: null,
  ...overrides,
});

const SUPPLIERS: readonly SupplierOpenOrders[] = [
  {
    supplier: "Dodávateľ Alfa",
    email: null,
    lines: [makeLine({ lineId: "a1", state: "objednane", ordered: false })],
  },
  {
    supplier: "Dodávateľ Beta",
    email: null,
    lines: [makeLine({ lineId: "b1", state: "caka_sa", ordered: false })],
  },
];

it("zobrazí chip 'Všetci' aj chip pre každého dodávateľa s počtom riadkov", () => {
  render(
    <OrdersToolbar
      suppliers={SUPPLIERS}
      selectedSupplier={null}
      onSelectSupplier={() => {}}
      hideResolved={false}
      onToggleHideResolved={() => {}}
    />,
  );

  expect(screen.getByTestId("supplier-chip-all").textContent).toBe("Všetci (2)");
  expect(screen.getByTestId("supplier-chip-Dodávateľ Alfa").textContent).toBe("Dodávateľ Alfa (1)");
  expect(screen.getByTestId("supplier-chip-Dodávateľ Beta").textContent).toBe("Dodávateľ Beta (1)");
});

it("klik na chip dodávateľa zavolá onSelectSupplier s jeho menom", () => {
  const onSelectSupplier = vi.fn();
  render(
    <OrdersToolbar
      suppliers={SUPPLIERS}
      selectedSupplier={null}
      onSelectSupplier={onSelectSupplier}
      hideResolved={false}
      onToggleHideResolved={() => {}}
    />,
  );

  fireEvent.click(screen.getByTestId("supplier-chip-Dodávateľ Beta"));
  expect(onSelectSupplier).toHaveBeenCalledWith("Dodávateľ Beta");
});

it("klik na 'Všetci' zavolá onSelectSupplier s null", () => {
  const onSelectSupplier = vi.fn();
  render(
    <OrdersToolbar
      suppliers={SUPPLIERS}
      selectedSupplier="Dodávateľ Alfa"
      onSelectSupplier={onSelectSupplier}
      hideResolved={false}
      onToggleHideResolved={() => {}}
    />,
  );

  fireEvent.click(screen.getByTestId("supplier-chip-all"));
  expect(onSelectSupplier).toHaveBeenCalledWith(null);
});

it("issue 614: dodávateľ s neodškrtnutým riadkom nie je 'done', nech má riadok akýkoľvek stav", () => {
  render(
    <OrdersToolbar
      suppliers={[
        { supplier: "ROY", email: null, lines: [makeLine({ lineId: "r1", state: "nedostupne" }), makeLine({ lineId: "r2", state: "skladom", ordered: true })] },
      ]}
      selectedSupplier={null}
      onSelectSupplier={() => {}}
      hideResolved={false}
      onToggleHideResolved={() => {}}
    />,
  );
  expect(screen.getByTestId("supplier-chip-ROY").className).not.toContain("done");
  expect(screen.getByTestId("orders-summary").textContent).toContain("Ostáva vybaviť 1 z 2");
});

it("vybraný chip nesie triedu 'active', dodávateľ bez nevybavených riadkov triedu 'done'", () => {
  const doneSupplier: readonly SupplierOpenOrders[] = [
    { supplier: "Hotový", email: null, lines: [makeLine({ lineId: "h1", state: "skladom", ordered: true })] },
  ];
  render(
    <OrdersToolbar
      suppliers={doneSupplier}
      selectedSupplier="Hotový"
      onSelectSupplier={() => {}}
      hideResolved={false}
      onToggleHideResolved={() => {}}
    />,
  );

  const chip = screen.getByTestId("supplier-chip-Hotový");
  expect(chip.className).toContain("active");
  expect(chip.className).toContain("done");
});

// issue 263: majiteľ, doslovne "'Všetci' chip keeps its neutral/selected
// behaviour — it has no data state of its own" — na rozdiel od skutočných
// dodávateľských čipov (`chip.done`/žiadny modifikátor = zelená/červená dátový
// stav) čip "Všetci" dostáva VŽDY `chip-all` (nikdy `done`, aj keď sú VŠETKY
// riadky naprieč VŠETKÝMI dodávateľmi vybavené) — farba jeho pozadia je
// neutrálna alebo (keď je vybraný) rovnaká `active` oranžová ako každý iný čip.
it("čip 'Všetci' nesie triedu 'chip-all' a NIKDY 'done', aj keď sú všetky riadky vybavené", () => {
  const vsetkoHotove: readonly SupplierOpenOrders[] = [
    { supplier: "Dodávateľ Hotový", email: null, lines: [makeLine({ lineId: "h1", state: "skladom", ordered: true })] },
  ];
  render(
    <OrdersToolbar
      suppliers={vsetkoHotove}
      selectedSupplier={null}
      onSelectSupplier={() => {}}
      hideResolved={false}
      onToggleHideResolved={() => {}}
    />,
  );

  const vsetciChip = screen.getByTestId("supplier-chip-all");
  expect(vsetciChip.className).toContain("chip-all");
  expect(vsetciChip.className).not.toContain("done");

  const dodavatelChip = screen.getByTestId("supplier-chip-Dodávateľ Hotový");
  expect(dodavatelChip.className).not.toContain("chip-all");
  expect(dodavatelChip.className).toContain("done");
});

it("súhrn počíta 'Všetci' cez všetky riadky a mení sa podľa vybraného dodávateľa", () => {
  const { rerender } = render(
    <OrdersToolbar
      suppliers={SUPPLIERS}
      selectedSupplier={null}
      onSelectSupplier={() => {}}
      hideResolved={false}
      onToggleHideResolved={() => {}}
    />,
  );
  expect(screen.getByTestId("orders-summary").textContent).toBe("Ostáva vybaviť 2 z 2 · Čaká sa 1");

  rerender(
    <OrdersToolbar
      suppliers={SUPPLIERS}
      selectedSupplier="Dodávateľ Beta"
      onSelectSupplier={() => {}}
      hideResolved={false}
      onToggleHideResolved={() => {}}
    />,
  );
  expect(screen.getByTestId("orders-summary").textContent).toBe("Dodávateľ Beta: ostáva vybaviť 1 z 1 · Čaká sa 1");
});

it("prepínač 'skryť vybavené' zobrazí správny text podľa stavu a klik zavolá callback", () => {
  const onToggleHideResolved = vi.fn();
  const { rerender } = render(
    <OrdersToolbar
      suppliers={SUPPLIERS}
      selectedSupplier={null}
      onSelectSupplier={() => {}}
      hideResolved={false}
      onToggleHideResolved={onToggleHideResolved}
    />,
  );

  const toggle = screen.getByTestId("orders-hide-resolved-toggle");
  expect(toggle.textContent).toBe("👁 Skryť vybavené");
  expect(toggle.title).toBe("Skryť riadky, ktoré sú už odškrtnuté");
  fireEvent.click(toggle);
  expect(onToggleHideResolved).toHaveBeenCalledTimes(1);

  rerender(
    <OrdersToolbar
      suppliers={SUPPLIERS}
      selectedSupplier={null}
      onSelectSupplier={() => {}}
      hideResolved={true}
      onToggleHideResolved={onToggleHideResolved}
    />,
  );
  expect(screen.getByTestId("orders-hide-resolved-toggle").textContent).toBe("🙈 Vybavené skryté");
});

// issue 452: čipy dodávateľov idú abecedne (case-insensitive, slovenské
// locale), "Všetci" vždy prvý, "(bez dodávateľa)" naposledy.
it("čipy dodávateľov sú zoradené abecedne, 'Všetci' prvý a '(bez dodávateľa)' naposledy", () => {
  const neusporiadané: readonly SupplierOpenOrders[] = [
    { supplier: "WETLAND", email: null, lines: [makeLine({ lineId: "w1" })] },
    { supplier: "(bez dodávateľa)", email: null, lines: [makeLine({ lineId: "n1" })] },
    { supplier: "betalov", email: null, lines: [makeLine({ lineId: "b1" })] },
    { supplier: "Forest", email: null, lines: [makeLine({ lineId: "f1" })] },
  ];
  render(
    <OrdersToolbar
      suppliers={neusporiadané}
      selectedSupplier={null}
      onSelectSupplier={() => {}}
      hideResolved={false}
      onToggleHideResolved={() => {}}
    />,
  );

  const čipy = Array.from(screen.getByTestId("orders-toolbar").querySelectorAll(".chip"));
  // Každá skupina má presne 1 riadok, Všetci = 4 — poradie čipov je tak
  // deterministické aj s počtami.
  expect(čipy.map((c) => c.textContent)).toEqual([
    "Všetci (4)",
    "betalov (1)",
    "Forest (1)",
    "WETLAND (1)",
    "(bez dodávateľa) (1)",
  ]);
});

it("issue 480 — chip zahŕňa predajňové riadky v počte aj v done farbe, floor-only skupina", () => {
  const floorRow = (ordered: boolean) => ({
    noteId: "n1",
    variantCode: "F-1",
    productKey: "pk-f1",
    productName: "Produkt",
    sizeLabel: null,
    customerName: "Zákazník",
    quantity: 1,
    ourUrl: null,
    supplierUrl: null,
    supplierNote: null,
    state: "objednane" as const,
    comment: null,
    createdAt: "2026-08-20T00:00:00.000Z",
    ordered,
  });
  const suppliers: readonly SupplierOpenOrders[] = [
    // Floor-only skupina, predajňový riadok objednaný → chip je „done".
    { supplier: "Len Predajňa", email: null, lines: [], floorRows: [floorRow(true)] },
    // Order riadok vybavený, ALE predajňový riadok neobjednaný → NIE „done".
    {
      supplier: "Zmiešaná",
      email: null,
      lines: [makeLine({ lineId: "m1", ordered: true, state: "skladom" })],
      floorRows: [floorRow(false)],
    },
  ];
  render(
    <OrdersToolbar
      suppliers={suppliers}
      selectedSupplier={null}
      onSelectSupplier={() => {}}
      hideResolved={false}
      onToggleHideResolved={() => {}}
    />,
  );

  const lenPredajna = screen.getByTestId("supplier-chip-Len Predajňa");
  expect(lenPredajna.textContent).toBe("Len Predajňa (1)");
  expect(lenPredajna.className).toContain("done");

  const zmiesana = screen.getByTestId("supplier-chip-Zmiešaná");
  expect(zmiesana.textContent).toBe("Zmiešaná (2)"); // 1 order + 1 predajňový
  expect(zmiesana.className).not.toContain("done"); // predajňový riadok ešte neobjednaný

  // „Všetci" = 0+1 (Len Predajňa) + 1+1 (Zmiešaná) = 3.
  expect(screen.getByTestId("supplier-chip-all").textContent).toBe("Všetci (3)");
});
