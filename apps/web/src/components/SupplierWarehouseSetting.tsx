import { useEffect, useRef, useState, type JSX } from "react";
import type { Me } from "../api.js";
import {
  fetchSupplierWarehouse,
  PairingReviewUnauthorizedError,
  saveSupplierWarehouse,
  type SupplierWarehouseSetting as Setting,
} from "../pairingReviewApi.js";

// Rovnaké role, ktoré server vyžaduje pre `PUT /api/pairing-review/supplier-warehouse`.
const CAN_EDIT_ROLES: ReadonlySet<Me["role"]> = new Set(["admin", "manazer"]);

// Sklad dodávateľov pri e-shope s viacerými skladmi: stavy z Párovania
// („Dodávateľ nemá skladom"/„Už sa nebude predávať") zapisujú do Shoptetu zásobu 0 —
// pri dvoch skladoch LEN do tohto skladu, nikdy do predajne. Bez nastavenia sa
// pri viacerých skladoch nezapíše nič (karta v Upozorneniach).
export function SupplierWarehouseSetting({
  role,
  onSessionExpired,
}: {
  readonly role: Me["role"];
  readonly onSessionExpired: () => void;
}): JSX.Element {
  const canEdit = CAN_EDIT_ROLES.has(role);
  const [setting, setSetting] = useState<Setting | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    fetchSupplierWarehouse()
      .then((loaded) => {
        if (!mountedRef.current) return;
        setSetting(loaded);
        setDraft(loaded.name ?? "");
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return;
        if (err instanceof PairingReviewUnauthorizedError) {
          onSessionExpired();
          return;
        }
        setError("Nastavenie skladu dodávateľov sa nepodarilo načítať.");
      });
    return () => {
      mountedRef.current = false;
    };
    // `onSessionExpired` je stabilná funkcia z `App.tsx` (rovnaký vzor ako sesterské obrazovky).
  }, []);

  function save(): void {
    setBusy(true);
    setError("");
    setNotice("");
    saveSupplierWarehouse(draft)
      .then((name) => {
        if (!mountedRef.current) return;
        setSetting((prev) => (prev === null ? prev : { ...prev, name }));
        setDraft(name ?? "");
        setNotice(name === null ? "Sklad dodávateľov zrušený." : `Uložené: ${name}`);
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return;
        if (err instanceof PairingReviewUnauthorizedError) {
          onSessionExpired();
          return;
        }
        setError(err instanceof Error ? err.message : "Uloženie sa nepodarilo.");
      })
      .finally(() => {
        if (mountedRef.current) setBusy(false);
      });
  }

  const warehouses = setting?.exportWarehouses ?? [];
  let shapeText = "";
  if (setting?.exportShape === "none") shapeText = "Zatiaľ nie je načítaný žiadny zoznam produktov zo Shoptetu.";
  else if (setting?.exportShape === "single") shapeText = "Posledný zoznam produktov zo Shoptetu má jeden sklad (stĺpec stock) — nastavenie sa zatiaľ nepoužíva.";
  else if (setting?.exportShape === "multi") shapeText = `Sklady v posledných zoznamoch produktov zo Shoptetu: ${warehouses.join(", ")}`;

  return (
    <div className="card" data-testid="supplier-warehouse-setting">
      {/* Bez nadpisu: obrazovka Párovanie zámerne nemá vlastné nadpisy (PairingReviewSection.test.tsx). */}
      <p>
        <strong>Sklad dodávateľov</strong>
      </p>
      <p>
        Keď má e-shop v Shoptete viac skladov, stavy „Dodávateľ nemá skladom“/„Už sa nebude predávať“ zapisujú zásobu 0
        len do skladu dodávateľov, nikdy do predajne. Bez nastaveného skladu sa vtedy do Shoptetu nezapíše nič.
      </p>
      {setting !== null && <p data-testid="supplier-warehouse-export">{shapeText}</p>}
      {error !== "" && <p role="alert">{error}</p>}
      {notice !== "" && <p role="status">{notice}</p>}
      {setting !== null &&
        (canEdit ? (
          <div className="autohead">
            <label>
              Názov skladu dodávateľov:{" "}
              <input
                type="text"
                list="supplier-warehouse-options"
                value={draft}
                maxLength={200}
                data-testid="supplier-warehouse-input"
                onChange={(e) => {
                  setDraft(e.target.value);
                }}
              />
            </label>
            <datalist id="supplier-warehouse-options">
              {warehouses.map((w) => (
                <option key={w} value={w} />
              ))}
            </datalist>
            <button type="button" className="btn sm" disabled={busy} onClick={save} data-testid="supplier-warehouse-save">
              {busy ? "Ukladám…" : "Uložiť"}
            </button>
          </div>
        ) : (
          <p data-testid="supplier-warehouse-value">Nastavený sklad dodávateľov: {setting.name ?? "nenastavený"}</p>
        ))}
    </div>
  );
}
