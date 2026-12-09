/**
 * Messaggi essenziali e merge errori griglia (copertura + composizione + persona).
 * Usato da report Errori e tooltip cella/chip.
 */

import type { RoleCompositionMissing } from "./role-composition";

export function formatGridDateIt(isoDate: string): string {
  try {
    return new Intl.DateTimeFormat("it-IT").format(new Date(`${isoDate}T00:00:00.000Z`));
  } catch {
    return isoDate;
  }
}

/** Giorno del mese (es. "22") per messaggi riposo-notte. */
export function formatGridDayNum(isoDate: string): string {
  const d = Number(isoDate.slice(8, 10));
  return Number.isFinite(d) ? String(d) : isoDate;
}

export function shortMissingRoleMessage(role: string, missing: number): string {
  const r = role.trim();
  if (!r || missing <= 0) return "";
  if (r.toLowerCase() === "persona") {
    if (missing === 1) return "Manca 1 persona";
    return `Mancano ${missing} persone`;
  }
  if (r.toLowerCase() === "extra senza ruolo") {
    return missing === 1 ? "Extra senza ruolo" : `Extra senza ruolo (${missing})`;
  }
  if (missing === 1) return `Manca ${r}`;
  return `Mancano ${missing} ${r}`;
}

export type PersonIssueKind =
  | "rest_after_night"
  | "unavailable"
  | "holiday"
  | "overlap"
  | "multi_required"
  | "stale_shift"
  | "solver";

export type PersonIssueDraft = {
  assignmentId: string;
  memberLabel: string;
  dateStr: string;
  shiftTypeId: string;
  kind: PersonIssueKind;
  variant: "error" | "warning";
  /** Data della notte precedente (ISO) per rest_after_night. */
  nightDate?: string;
  /** Messaggio già pronto (es. avviso motore). */
  customMessage?: string;
};

export function personIssueMessage(p: PersonIssueDraft): string {
  if (p.customMessage?.trim()) return p.customMessage.trim();
  const name = p.memberLabel.trim() || "Persona";
  switch (p.kind) {
    case "rest_after_night": {
      const day = p.nightDate ? formatGridDayNum(p.nightDate) : "?";
      return `${name} ha fatto notte il ${day}, manca riposo`;
    }
    case "unavailable":
      return `${name} giorno non disponibile`;
    case "holiday":
      return `${name} evita festivi`;
    case "overlap":
      return `${name} doppio turno`;
    case "multi_required":
      return `${name} più obblighi stesso giorno`;
    case "stale_shift":
      return `${name} turno non attivo`;
    case "solver":
      return `${name} avviso motore`;
    default:
      return name;
  }
}

export type CellCoverageInput = {
  dateStr: string;
  shiftTypeId: string;
  shiftName: string;
  assigned: number;
  minStaff: number;
  maxStaff?: number | null;
  missingRoles?: RoleCompositionMissing[];
  stale?: boolean;
  overstaffed?: boolean;
};

/** Problemi di copertura/composizione per una cella (essenziali, senza duplicare min+ruolo). */
export function cellCoverageProblems(input: CellCoverageInput): string[] {
  const problems: string[] = [];
  if (input.stale) {
    problems.push("Turno non attivo");
    return problems;
  }

  const roles = input.missingRoles ?? [];
  if (roles.length > 0) {
    for (const r of roles) {
      const msg = shortMissingRoleMessage(r.role, r.missing);
      if (msg) problems.push(msg);
    }
  } else if (input.assigned < input.minStaff) {
    if (input.assigned === 0) problems.push("Slot vuoto");
    else {
      const n = input.minStaff - input.assigned;
      problems.push(n === 1 ? "Manca 1 persona" : `Mancano ${n} persone`);
    }
  }

  const over =
    input.overstaffed === true ||
    (input.maxStaff != null && input.assigned > input.maxStaff);
  if (over) problems.push("Troppe persone");

  return problems;
}

export type UnifiedShiftIssue = {
  cellKey: string;
  dateStr: string;
  shiftTypeId: string;
  shiftName: string;
  /** Problemi cella + persona, già essenziali e deduplicati. */
  problems: string[];
};

export type UnifiedDayIssue = {
  dateStr: string;
  dateLabel: string;
  shifts: UnifiedShiftIssue[];
};

export type BuildUnifiedGridIssuesInput = {
  /** Ordine fasce come in griglia. */
  shiftTypes: Array<{ id: string; name: string }>;
  coverageCells: CellCoverageInput[];
  personIssues: PersonIssueDraft[];
};

function dedupeProblems(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of list) {
    const t = p.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/**
 * Un giorno × fasce con problemi, testo continuo per report/tooltip.
 * Person issues entrano nella fascia dell'assegnazione.
 */
export function buildUnifiedGridIssues(input: BuildUnifiedGridIssuesInput): {
  days: UnifiedDayIssue[];
  byCellKey: Map<string, UnifiedShiftIssue>;
  personByAssignmentId: Map<string, { message: string; variant: "error" | "warning" }>;
  problemCount: number;
} {
  const byCell = new Map<
    string,
    {
      dateStr: string;
      shiftTypeId: string;
      shiftName: string;
      problems: string[];
    }
  >();

  const shiftNameById = new Map(input.shiftTypes.map((s) => [s.id, s.name]));
  const shiftOrder = new Map(input.shiftTypes.map((s, i) => [s.id, i]));

  for (const c of input.coverageCells) {
    const cellKey = `${c.dateStr}|${c.shiftTypeId}`;
    const problems = cellCoverageProblems(c);
    if (problems.length === 0) continue;
    const prev = byCell.get(cellKey);
    if (prev) {
      prev.problems.push(...problems);
    } else {
      byCell.set(cellKey, {
        dateStr: c.dateStr,
        shiftTypeId: c.shiftTypeId,
        shiftName: c.shiftName || shiftNameById.get(c.shiftTypeId) || "Turno",
        problems: [...problems],
      });
    }
  }

  const personByAssignmentId = new Map<string, { message: string; variant: "error" | "warning" }>();
  for (const p of input.personIssues) {
    const message = personIssueMessage(p);
    personByAssignmentId.set(p.assignmentId, { message, variant: p.variant });
    const cellKey = `${p.dateStr}|${p.shiftTypeId}`;
    const prev = byCell.get(cellKey);
    if (prev) {
      prev.problems.push(message);
    } else {
      byCell.set(cellKey, {
        dateStr: p.dateStr,
        shiftTypeId: p.shiftTypeId,
        shiftName: shiftNameById.get(p.shiftTypeId) || "Turno",
        problems: [message],
      });
    }
  }

  const byCellKey = new Map<string, UnifiedShiftIssue>();
  for (const [cellKey, v] of byCell) {
    byCellKey.set(cellKey, {
      cellKey,
      dateStr: v.dateStr,
      shiftTypeId: v.shiftTypeId,
      shiftName: v.shiftName,
      problems: dedupeProblems(v.problems),
    });
  }

  const byDate = new Map<string, UnifiedShiftIssue[]>();
  for (const issue of byCellKey.values()) {
    const list = byDate.get(issue.dateStr) ?? [];
    list.push(issue);
    byDate.set(issue.dateStr, list);
  }

  const days: UnifiedDayIssue[] = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dateStr, shifts]) => ({
      dateStr,
      dateLabel: formatGridDateIt(dateStr),
      shifts: shifts.sort(
        (a, b) =>
          (shiftOrder.get(a.shiftTypeId) ?? 0) - (shiftOrder.get(b.shiftTypeId) ?? 0) ||
          a.shiftName.localeCompare(b.shiftName, "it"),
      ),
    }));

  let problemCount = 0;
  for (const d of days) {
    for (const s of d.shifts) problemCount += s.problems.length;
  }

  return { days, byCellKey, personByAssignmentId, problemCount };
}

/** Testo piano per tooltip di una cella (problemi uniti da « | »). */
export function cellIssuesTooltip(issue: UnifiedShiftIssue | undefined): string | null {
  if (!issue || issue.problems.length === 0) return null;
  return issue.problems.join(" | ");
}
