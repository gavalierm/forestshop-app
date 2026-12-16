import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { fetchPairingSizeMarks, PairingReviewUnauthorizedError, sendPairingSizeMark, type PairingSizeMark } from "../pairingReviewApi.js";
import { useStaleResponseGuard } from "../useStaleResponseGuard.js";

// Ručné značky VEĽKOSTÍ (rozhodnutie majiteľa 16. 12. 2026): „Dodávateľ nemá"
// zapíše najbližší stavový zápis ako 0 v sklade dodávateľov (pri jednom sklade
// `stock`) len pre túto veľkosť a automatika ju potom nezapne ani nevypne.
// „Zrušiť značku" vráti veľkosť automatike — to isté ako „✓ Vybavené" na
// karte „Veľkosť vypnutá" v Upozorneniach. Zoznam sa načíta až po rozbalení.

function stockText(size: PairingSizeMark): string {
  if (size.stockByWarehouse === null) return `sklad: ${String(size.stock)} ks`;
  return Object.entries(size.stockByWarehouse)
    .map(([name, value]) => `${name}: ${String(value)}`)
    .join(" · ");
}

// Veľkosť produktu s rozhodnutím Párovania automatika nemení — riadi ju rozhodnutie.
const DECISION_TEXT = { unavailable: "📦 Riadi rozhodnutie produktu „Dodávateľ nemá skladom“", discontinued: "🚫 Riadi rozhodnutie produktu „Predaj skončil“" } as const;

function statusText(size: PairingSizeMark): string {
  if (size.saleEnded) return "🚫 Predaj skončil";
  if (size.markPending) return "✋ Dodávateľ nemá (čaká na zápis do Shoptetu)";
  if (size.marked) return size.markedInShoptet ? "✋ Vypnutá v Shoptete" : "✋ Dodávateľ nemá";
  if (size.productDecision !== null) return DECISION_TEXT[size.productDecision];
  return "automatika";
}

export function PairingReviewSizeMarks({
  productKey,
  decisionStatus,
  onSessionExpired,
}: {
  readonly productKey: string;
  /** Rozhodnutie produktu v Párovaní — pri jeho zmene sa otvorený zoznam načíta znova. */
  readonly decisionStatus: string | null;
  readonly onSessionExpired: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [sizes, setSizes] = useState<readonly PairingSizeMark[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const guard = useStaleResponseGuard();

  const handleError = useCallback(
    (err: unknown, fallback: string) => {
      if (err instanceof PairingReviewUnauthorizedError) {
        onSessionExpired();
        return;
      }
      setError(err instanceof Error ? err.message : fallback);
    },
    [onSessionExpired],
  );

  const load = useCallback(() => {
    const seq = guard.begin();
    setError("");
    fetchPairingSizeMarks(productKey)
      .then((result) => {
        if (guard.isLatest(seq)) setSizes(result);
      })
      .catch((err: unknown) => {
        if (guard.isLatest(seq)) handleError(err, "Zoznam veľkostí sa nepodarilo načítať.");
      });
  }, [productKey, handleError]);

  // Zmena rozhodnutia produktu mení, kto veľkosti riadi: otvorený zoznam sa načíta znova.
  const shownDecision = useRef(decisionStatus);
  useEffect(() => {
    if (shownDecision.current === decisionStatus) return;
    shownDecision.current = decisionStatus;
    if (open) load();
  }, [decisionStatus, open, load]);

  const toggle = useCallback(() => {
    if (open) {
      guard.cancel();
      setOpen(false);
      return;
    }
    setOpen(true);
    setSizes(null);
    load();
  }, [open, load]);

  const mark = useCallback(
    (code: string, value: "off" | "clear") => {
      setError("");
      setBusy(true);
      sendPairingSizeMark(productKey, code, value)
        .then(load)
        .catch((err: unknown) => {
          handleError(err, "Uloženie značky sa nepodarilo.");
        })
        .finally(() => {
          setBusy(false);
        });
    },
    [productKey, load, handleError],
  );

  return (
    <div className="pairing-review-sizes" data-testid={`pairing-review-sizes-${productKey}`}>
      <button type="button" className="btn ghost sm" onClick={toggle} data-testid={`pairing-review-sizes-toggle-${productKey}`} aria-expanded={open}>
        {open ? "▾ Veľkosti" : "▸ Veľkosti"}
      </button>
      {open && (
        <>
          {error !== "" && <p role="alert">{error}</p>}
          {sizes === null && error === "" && <p className="muted">Načítavam veľkosti…</p>}
          {sizes !== null && (
            <ul className="pairing-review-size-list">
              {sizes.map((size) => (
                <li key={size.code} data-testid={`pairing-review-size-${size.code}`}>
                  <strong>{size.sizeLabel ?? size.code}</strong> <span className="muted">{stockText(size)}</span> ·{" "}
                  <span data-testid={`pairing-review-size-status-${size.code}`}>{statusText(size)}</span>{" "}
                  {/* Veľkosť, ktorú riadi rozhodnutie produktu, automatike vráti až zrušenie rozhodnutia — „Zrušiť značku“ sa neukazuje. */}
                  {!size.saleEnded && size.marked && size.productDecision === null && (
                    <button
                      type="button"
                      className="btn ghost sm"
                      disabled={busy}
                      onClick={() => {
                        mark(size.code, "clear");
                      }}
                      title="Veľkosť znova riadi automatika: keď dodávateľ má, zapne ju"
                      data-testid={`pairing-review-size-clear-${size.code}`}
                    >
                      Zrušiť značku
                    </button>
                  )}
                  {!size.saleEnded && !size.marked && (
                    <button
                      type="button"
                      className="btn warn sm"
                      disabled={busy}
                      onClick={() => {
                        mark(size.code, "off");
                      }}
                      title="Najbližší zápis do Shoptetu dá tejto veľkosti 0 v sklade dodávateľov. Automatika ju potom nezapne, kým značku nezrušíš."
                      data-testid={`pairing-review-size-off-${size.code}`}
                    >
                      Dodávateľ nemá
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
