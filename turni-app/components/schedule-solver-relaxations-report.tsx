import Link from "next/link";
import {
  formatIsoDateIt,
  isSolverRelaxationAlert,
  shortenSolverAlertMessage,
  shortRuleDisplayName,
  solverRelaxationShortTitle,
} from "@/lib/solver-relaxations-report";

type Props = {
  alerts: unknown;
  /** Se true e non ci sono avvisi salvati, non renderizza nulla (né titolo). */
  showEmptyHint?: boolean;
  /** Link opzionale al report mensile (stesso periodo). */
  monthReportHref?: string | null;
};

export function ScheduleSolverRelaxationsReport({ alerts, showEmptyHint, monthReportHref }: Props) {
  const raw = Array.isArray(alerts) ? alerts.filter(isSolverRelaxationAlert) : [];
  const list = raw.filter((a) => String((a as { type?: unknown }).type) !== "RELAXATION_APPLIED");
  if (list.length === 0) {
    if (!showEmptyHint) return null;
    return (
      <section className="card mt-3">
        <div className="card-body">
          <h2 className="h6 fw-semibold mb-2">Cosa ha ceduto il motore (ultima generazione)</h2>
          <p className="small text-secondary mb-0">
            Non ci sono note salvate dall’ultima «Genera turni» con compromessi visibili qui, oppure non è ancora stata
            eseguita una generazione da quando questa sezione è stata aggiunta.
          </p>
        </div>
      </section>
    );
  }

  return (
    <section className="card mt-3 border-warning">
      <div className="card-body">
        <h2 className="h6 fw-semibold mb-1">Cosa ha ceduto il motore (ultima generazione)</h2>
        <p className="small text-secondary mb-3">
          Elenco in linguaggio semplice di regole che il sistema avrebbe voluto rispettare alla lettera, ma ha dovuto
          ammorbidire per chiudere il piano. Non è un errore di calcolo: è un compromesso da rivedere a mano dove serve.
        </p>
        <div className="d-flex flex-column gap-3">
          {list.map((a, i) => {
            const type = String(a.type ?? "");
            const rawMsg = typeof a.message === "string" ? a.message : "";
            const title = solverRelaxationShortTitle(type);
            const chi = typeof a.memberLabel === "string" ? a.memberLabel : null;
            const nomeRegola = typeof a.ruleName === "string" ? a.ruleName : null;
            const shiftNm = typeof a.shiftTypeName === "string" ? a.shiftTypeName : null;
            const giornoSlot = typeof a.date === "string" ? a.date : null;
            const ruleLbl = typeof a.ruleLabel === "string" ? a.ruleLabel : null;
            const msg =
              type === "DOW_RULE_RELAXED"
                ? shortenSolverAlertMessage(rawMsg, chi, nomeRegola)
                : rawMsg;

            return (
              <div key={`${type}-${i}`} className="border rounded p-3 bg-body-secondary bg-opacity-25">
                <div className="fw-semibold small text-warning-emphasis mb-1">{title}</div>
                {type === "DOW_RULE_RELAXED" ? (
                  <p className="small mb-0 text-body">
                    {chi ? <>{chi} viola regola </> : null}
                    {nomeRegola ? <strong>{shortRuleDisplayName(nomeRegola)}</strong> : msg}
                    {!chi && !nomeRegola ? msg : null}
                  </p>
                ) : (
                  <>
                    {(type === "ALWAYS_WITH_RELAXED" ||
                      type === "NEVER_WITH_RELAXED" ||
                      type === "COVERAGE_SHORTFALL") &&
                    (giornoSlot || shiftNm || ruleLbl) ? (
                      <p className="small text-secondary mb-1">
                        {[giornoSlot ? formatIsoDateIt(giornoSlot) : null, shiftNm, ruleLbl]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    ) : null}
                    <p className="small mb-0 text-body">{msg}</p>
                  </>
                )}
              </div>
            );
          })}
        </div>
        {monthReportHref ? (
          <p className="small text-secondary mb-0 mt-3">
            <Link href={monthReportHref}>Report completo del periodo (copertura, CSV, riepilogo)</Link>
          </p>
        ) : null}
      </div>
    </section>
  );
}
