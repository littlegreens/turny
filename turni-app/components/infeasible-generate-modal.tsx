"use client";

import Link from "next/link";
import type { InfeasibilityHints } from "@/lib/infeasibility-hints";

export type SolverAlertItem = {
  type: string;
  message?: string;
  memberId?: string;
  date?: string;
  shiftTypeId?: string;
};

type Props = {
  open: boolean;
  onClose: () => void;
  message: string;
  hints: InfeasibilityHints | null;
  /** Motivi strutturati restituiti dal motore (conflitti obblighi, riepilogo vincoli, …). */
  solverAlerts?: SolverAlertItem[];
  orgSlug: string;
  calId: string;
};

const NOISE_TYPES = new Set([
  "INFEASIBLE_AFTER_RELAXATIONS",
  "RELAXATION_APPLIED",
  "INFEASIBLE_HINT",
]);

export function InfeasibleGenerateModal({
  open,
  onClose,
  message,
  hints,
  solverAlerts = [],
  orgSlug,
  calId,
}: Props) {
  if (!open) return null;

  const calHref = `/${orgSlug}/${calId}`;
  const concreteAlerts = solverAlerts.filter((a) => a.message && !NOISE_TYPES.has(a.type));
  const fallbackAlerts = concreteAlerts.length > 0 ? concreteAlerts : solverAlerts.filter((a) => a.message);
  const hintItems = hints?.suggestions ?? [];

  return (
    <>
      <div className="modal fade show d-block" tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="infeasible-modal-title">
        <div className="modal-dialog modal-dialog-scrollable modal-lg modal-dialog-centered">
          <div className="modal-content turny-modal">
            <div className="modal-header border-bottom">
              <h5 className="modal-title" id="infeasible-modal-title">
                Generazione non possibile
              </h5>
              <button type="button" className="btn-close" aria-label="Chiudi" onClick={onClose} />
            </div>
            <div className="modal-body">
              <p className="small mb-3">{message}</p>

              {fallbackAlerts.length > 0 ? (
                <div className="mb-3">
                  <h6 className="fw-semibold mb-2">Cosa non torna</h6>
                  <ol className="small mb-0 ps-3">
                    {fallbackAlerts.map((a, i) => (
                      <li key={`${a.type}-${i}`} className="mb-2">
                        {a.message}
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}

              {hintItems.length > 0 && fallbackAlerts.length === 0 ? (
                <div className="mb-3">
                  <h6 className="fw-semibold mb-2">Cosa controllare</h6>
                  <ul className="list-unstyled mb-0">
                    {hintItems.map((s) => (
                      <li key={s.id} className="mb-2 small">
                        <span className="fw-semibold">{s.title}.</span> {s.body}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {hintItems.length > 0 && fallbackAlerts.length > 0 ? (
                <details className="mb-3">
                  <summary className="small text-secondary">Altri punti dalla griglia</summary>
                  <ul className="list-unstyled mb-0 mt-2">
                    {hintItems.slice(0, 8).map((s) => (
                      <li key={s.id} className="mb-2 small">
                        <span className="fw-semibold">{s.title}.</span> {s.body}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}

              <div className="mt-2">
                <Link href={calHref} className="btn btn-sm btn-success" onClick={onClose}>
                  Apri il calendario
                </Link>
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-primary" onClick={onClose}>
                Ho capito
              </button>
            </div>
          </div>
        </div>
      </div>
      <div className="modal-backdrop fade show" onClick={onClose} />
    </>
  );
}
