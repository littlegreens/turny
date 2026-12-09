"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { flushSync } from "react-dom";
import { Fragment, type DragEvent, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { ConfirmModal } from "@/components/confirm-modal";
import { useBeforeUnloadWhen } from "@/hooks/use-unsaved-prompt";
import { ColorPalettePicker } from "@/components/color-palette-picker";
import { DateMultiPicker } from "@/components/date-multi-picker";
import { InfeasibleGenerateModal, type SolverAlertItem } from "@/components/infeasible-generate-modal";
import { useAppToast } from "@/components/app-toast-provider";
import type { InfeasibilityHints } from "@/lib/infeasibility-hints";
import { isShiftActiveOnDate, isFestivoOverride, parseHolidayOverrides, type HolidayOverrideDraft } from "@/lib/holiday-overrides";
import { ScheduleHolidayOverridesPanel } from "@/components/schedule-holiday-overrides-panel";
import { ScheduleExcelExportButton } from "@/components/schedule-excel-export-button";
import { ScheduleSolverRelaxationsReport } from "@/components/schedule-solver-relaxations-report";
import type { CoverageAlert, ExtraReportRow, MemberReportRow } from "@/lib/schedule-report";
import { parseProfessionalRoles } from "@/lib/professional-roles";
import { scanRoleCompositionIssues } from "@/lib/role-composition";
import {
  buildUnifiedGridIssues,
  cellIssuesTooltip,
  type CellCoverageInput,
  type PersonIssueDraft,
} from "@/lib/schedule-grid-issues";
import type { ScheduleExtraPerson } from "@/lib/schedule-extra-people";
import { ProfessionalRoleInput } from "@/components/professional-role-input";
import {
  buildSolverRelaxationCellHighlights,
  hasUserVisibleSolverRelaxation,
  isSolverRelaxationAlert,
} from "@/lib/solver-relaxations-report";
import {
  SCHEDULE_PREVIEW_ZOOM_LEVELS,
  buildSchedulePreviewCalendarWeekRows,
  ScheduleReadonlyCalendarWeeks,
  ScheduleReadonlyStandardTable,
  type SchedulePreviewMemberColor,
} from "@/components/schedule-readonly-preview";
import {
  activeShiftTypesForSlotOnDate,
  layoutSlotsForDate,
  WEEKLY_SLOT_LABELS,
  type WeeklySlot,
} from "@/lib/weekly-unavailability";

type SolverMetaPayload = {
  wallTimeSec?: number;
  cpStatus?: string;
  timeLimitSec?: number;
  passLabel?: string;
};

function solverMetaHint(meta: SolverMetaPayload | null | undefined): string {
  if (meta?.wallTimeSec == null) return "";
  const sec = meta.wallTimeSec;
  const quality =
    meta.cpStatus === "OPTIMAL"
      ? "ottimo provato dal motore"
      : "soluzione ammissibile (può esistere di meglio entro i vincoli)";
  const budget =
    meta.timeLimitSec != null && sec < meta.timeLimitSec * 0.15
      ? " — fermato presto, spazio di ricerca esplorato in parte"
      : "";
  return ` Motore OR-Tools: ${sec}s, ${quality}${budget}.`;
}

type ShiftTypeCol = {
  id: string;
  name: string;
  startTime: string;
  endTime: string;
  color: string;
  minStaff: number;
  maxStaff: number | null;
  activeWeekdays: number[];
  rules?: unknown;
};

/** Deriva solo dayOff dalle fasce (dayMust si imposta solo cliccando il giorno). */
function syncMemberDayOffFromShifts(
  date: string,
  shiftOff: Record<string, boolean>,
  shiftMust: Record<string, boolean>,
  shiftTypesList: ShiftTypeCol[],
  isActive: (date: string, st: ShiftTypeCol) => boolean,
): boolean {
  const activeSts = shiftTypesList.filter((st) => isActive(date, st));
  if (!activeSts.length) return false;

  const allUnavailable = activeSts.every((st) => {
    const k = `${date}|${st.id}`;
    return shiftOff[k] && !shiftMust[k];
  });
  return allUnavailable;
}

function dateHasSlotMust(
  date: string,
  shiftOff: Record<string, boolean>,
  shiftMust: Record<string, boolean>,
  shiftTypesList: ShiftTypeCol[],
  isActive: (date: string, st: ShiftTypeCol) => boolean,
): boolean {
  return shiftTypesList.some((st) => {
    if (!isActive(date, st)) return false;
    const k = `${date}|${st.id}`;
    return shiftMust[k] && !shiftOff[k];
  });
}

type MemberOpt = {
  id: string;
  userId?: string;
  label: string;
  professionalRole?: string;
  contractShiftsWeek: number | null;
  contractShiftsMonth: number | null;
  /** Giorni ferie nel periodo turno: riducono il tetto `contractShiftsMonth`. */
  vacationDays: number;
  configMaxNights: number | null;
  configMaxSaturdays: number | null;
  configMaxSundays: number | null;
  /** Anagrafica: non lavora nei giorni festivo del periodo. */
  noHolidayWork?: boolean;
  /** Coppie ricorrenti «weekday|shiftTypeId» (indisponibilità settimanali HARD). */
  baseBlockedShiftKeys: string[];
  memberColor: string | null;
  /** Colore anagrafica (senza override calendario), per anteprima «usa anagrafica». */
  orgDisplayColor?: string | null;
  /** Solo override calendario (#hex); se null → griglia usa org/resolve. */
  calendarColorOverride: string | null;
  /** Preferenza solver per coprire buchi in questo periodo. */
  extraAvailability?: boolean;
};

export type GridAssignment = {
  id: string;
  memberId: string;
  /** Persona extra (non in anagrafica): memberId è stringa vuota. */
  isGuest?: boolean;
  guestLabel?: string;
  guestColor?: string | null;
  guestExtraPersonId?: string;
  guestProfessionalRole?: string;
  shiftTypeId: string;
  date: string;
  memberLabel: string;
  shiftTypeName: string;
  shiftTypeColor: string;
  /** true se creato da «Genera turni» (evidenziazione buchi solo dopo auto-generazione). */
  isAutoGenerated?: boolean;
};

function shiftDateAddIso(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isNightShiftType(st: Pick<ShiftTypeCol, "name" | "startTime" | "endTime">): boolean {
  return st.name.toLowerCase().includes("notte") || st.endTime <= st.startTime;
}

function memberHadNightOnDate(
  memberId: string,
  dateStr: string,
  assignments: GridAssignment[],
  shiftTypes: ShiftTypeCol[],
): boolean {
  return assignments.some((a) => {
    if (a.isGuest || a.memberId !== memberId || a.date !== dateStr) return false;
    const st = shiftTypes.find((x) => x.id === a.shiftTypeId);
    return st ? isNightShiftType(st) : false;
  });
}

type Unavail = {
  id: string;
  memberId: string;
  date: string;
  type: "UNAVAILABLE_DATE" | "UNAVAILABLE_SHIFT" | "REQUIRED_DATE" | "REQUIRED_SHIFT" | "CUSTOM";
  shiftTypeId: string | null;
  /** Per `CUSTOM`: GENERIC_DAY_UNLOCK | GENERIC_SHIFT_UNLOCK */
  note?: string | null;
};

type Props = {
  scheduleId: string;
  calId: string;
  /** Per redirect dopo archiviazione / ripristino */
  orgSlug: string;
  scheduleStatus: "DRAFT" | "PUBLISHED" | "ARCHIVED";
  /** OWNER / ADMIN / MANAGER: può gestire stato/configurazione del turno */
  canManageSchedule: boolean;
  calendarName?: string;
  periodLabel?: string;
  /** Tipo di periodo del turno aperto (come definito per quel calendario). */
  schedulePeriodType?: "MONTHLY" | "WEEKLY" | "CUSTOM";
  initialPreviewOpen?: boolean;
  currentUserId?: string;
  year: number;
  month: number;
  startDate?: string;
  endDate?: string;
  canEdit: boolean;
  scheduleRules?: unknown;
  extraPeople?: ScheduleExtraPerson[];
  professionalRoleSuggestions?: string[];
  /** Festivi / chiusure da calendar.rules (stessa forma salvata in DB). */
  holidayOverrides?: HolidayOverrideDraft[];
  shiftTypes: ShiftTypeCol[];
  members: MemberOpt[];
  assignments: GridAssignment[];
  monthlyUnavailable: Unavail[];
  reportSummary: {
    memberRows: MemberReportRow[];
    extraRows: ExtraReportRow[];
    coverageAlerts: CoverageAlert[];
    totals: { assignments: number; hours: number; shiftSlotsChecked: number };
  };
  /** Avvisi dell'ultima «Genera turni» salvati sul turno (generationLog). */
  initialSolverAlerts?: unknown[] | null;
  /** Timestamp ultima generazione automatica; assente se mai generato o dopo «Svuota». */
  lastAutoGenerateAt?: string | null;
};

function pad(n: number) {
  return String(n).padStart(2, "0");
}

/** Livelli zoom solo per l’area griglia del configuratore (tabella / calendario). */
const CONFIG_GRID_ZOOM_LEVELS = [0.72, 0.82, 0.92, 1, 1.12, 1.26, 1.42] as const;

function daysInMonth(year: number, month: number) {
  return new Date(year, month, 0).getDate();
}

/** Allineato a `activeWeekdays` su Calendar/ShiftType (0 = dom, 1 = lun, …). */
function utcDayOfWeek(dateStr: string): number {
  return new Date(`${dateStr}T00:00:00.000Z`).getUTCDay();
}

function addUtcDaysIso(dateStr: string, delta: number): string {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeIcsText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replaceAll("\r\n", "\\n")
    .replaceAll("\n", "\\n");
}

/** Sabato e domenica consecutivi entrambi nel periodo e senza turno → 1 WE libero. */
function countFreeFullWeekends(dates: string[], worked: Set<string>): number {
  const dateSet = new Set(dates);
  let n = 0;
  for (const dateStr of dates) {
    if (utcDayOfWeek(dateStr) !== 6) continue;
    const sun = addUtcDaysIso(dateStr, 1);
    if (!dateSet.has(sun)) continue;
    if (worked.has(dateStr) || worked.has(sun)) continue;
    n++;
  }
  return n;
}

function weekdayLabel(weekday: number): string {
  const map: Record<number, string> = { 0: "Dom", 1: "Lun", 2: "Mar", 3: "Mer", 4: "Gio", 5: "Ven", 6: "Sab" };
  return map[weekday] ?? String(weekday);
}

function formatDateIt(isoDate: string) {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  return new Intl.DateTimeFormat("it-IT").format(d);
}

function effectiveMaxShiftsMonthMember(m: MemberOpt | undefined, vacationOverride?: number): number | null {
  if (!m || m.contractShiftsMonth == null) return null;
  const vd = vacationOverride !== undefined ? vacationOverride : (m.vacationDays ?? 0);
  return Math.max(0, m.contractShiftsMonth - vd);
}

function memberShiftTargetsLine(m: MemberOpt | undefined): string {
  if (!m) return "nessuno";
  const parts: string[] = [];
  const eff = effectiveMaxShiftsMonthMember(m);
  if (eff != null) parts.push(`Max turni: ${eff}`);
  if (m.contractShiftsWeek != null) parts.push(`Max turni (settimana): ${m.contractShiftsWeek}`);
  return parts.length ? parts.join(" · ") : "nessuno";
}

function serializeMemberPopupState(
  vacationDays: number,
  extraAvailability: boolean,
  useOrgColor: boolean,
  color: string,
  dayOff: Record<string, boolean>,
  shiftOff: Record<string, boolean>,
  dayMust: Record<string, boolean>,
  shiftMust: Record<string, boolean>,
  dateStrs: string[],
  sts: ShiftTypeCol[],
) {
  const parts: string[] = [
    `vac:${vacationDays}`,
    `extra:${extraAvailability ? 1 : 0}`,
    useOrgColor ? "ORG1" : `HEX:${color}`,
  ];
  for (const d of dateStrs) parts.push(`d:${d}:${dayOff[d] ? 1 : 0}:${dayMust[d] ? 1 : 0}`);
  for (const d of dateStrs)
    for (const st of sts) {
      const k = `${d}|${st.id}`;
      parts.push(`s:${k}:${shiftOff[k] ? 1 : 0}:${shiftMust[k] ? 1 : 0}`);
    }
  return parts.join("\n");
}

export function ScheduleGridPanel({
  scheduleId,
  orgSlug,
  calId,
  scheduleStatus,
  canManageSchedule,
  calendarName,
  periodLabel,
  schedulePeriodType = "MONTHLY",
  initialPreviewOpen = false,
  currentUserId,
  year,
  month,
  startDate,
  endDate,
  canEdit,
  scheduleRules,
  extraPeople = [],
  professionalRoleSuggestions = [],
  holidayOverrides = [],
  shiftTypes,
  members,
  assignments,
  monthlyUnavailable,
  reportSummary,
  initialSolverAlerts = null,
  lastAutoGenerateAt = null,
}: Props) {
  const router = useRouter();
  const { showToast } = useAppToast();
  const holidayList = useMemo(() => holidayOverrides, [holidayOverrides]);
  const festivoDateSet = useMemo(() => {
    const scheduleDates = new Set(parseHolidayOverrides(scheduleRules).map((h) => h.date));
    return new Set(holidayList.filter((h) => isFestivoOverride(h, scheduleDates)).map((h) => h.date));
  }, [holidayList, scheduleRules]);
  const noHolidayWorkMemberIds = useMemo(() => {
    const s = new Set<string>();
    for (const m of members) {
      if (m.noHolidayWork) s.add(m.id);
    }
    return s;
  }, [members]);
  function shiftActive(dateStr: string, st: ShiftTypeCol): boolean {
    return isShiftActiveOnDate(holidayList, dateStr, utcDayOfWeek(dateStr), st.id, st.activeWeekdays);
  }
  function assignmentDayPersonKey(a: GridAssignment): string {
    if (a.isGuest) {
      return `G:${(a.guestLabel ?? a.memberLabel).trim()}|${a.guestColor ?? ""}|${a.date}`;
    }
    return `${a.memberId}|${a.date}`;
  }
  const canEditRules = canEdit && scheduleStatus === "DRAFT";
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [cellAddOpen, setCellAddOpen] = useState<null | { date: string; shiftTypeId: string }>(null);
  const [editingExtraId, setEditingExtraId] = useState<string | null>(null);
  const [guestNameDraft, setGuestNameDraft] = useState("");
  const [guestColorDraft, setGuestColorDraft] = useState("#6b7280");
  const [extraRoleDraft, setExtraRoleDraft] = useState("");
  const [clearOpen, setClearOpen] = useState(false);
  const [regenerateConfirmOpen, setRegenerateConfirmOpen] = useState(false);
  const importFileRef = useRef<HTMLInputElement | null>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importBundle, setImportBundle] = useState<unknown | null>(null);
  const [importReplaceCalendarRules, setImportReplaceCalendarRules] = useState(false);
  const [importLoading, setImportLoading] = useState(false);
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(members[0]?.id ?? null);
  const [memberPopupOpen, setMemberPopupOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(initialPreviewOpen);
  const [dragMemberId, setDragMemberId] = useState<string | null>(null);
  const [dragExtraPersonId, setDragExtraPersonId] = useState<string | null>(null);
  const [memberColorDraft, setMemberColorDraft] = useState<string>("#3B8BD4");
  const [memberDayOff, setMemberDayOff] = useState<Record<string, boolean>>({});
  const [memberShiftOff, setMemberShiftOff] = useState<Record<string, boolean>>({});
  const [memberDayMust, setMemberDayMust] = useState<Record<string, boolean>>({});
  const [memberShiftMust, setMemberShiftMust] = useState<Record<string, boolean>>({});
  const [memberBaseDayOff, setMemberBaseDayOff] = useState<Record<string, boolean>>({});
  const [memberBaseShiftOff, setMemberBaseShiftOff] = useState<Record<string, boolean>>({});
  const [hoverCellKey, setHoverCellKey] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [reportAccordions, setReportAccordions] = useState({
    persone: false,
    errori: false,
    festivi: false,
    regole: false,
  });
  const reportAutoOpenedRef = useRef(false);
  type RuleDraft = {
    id: string;
    name: string;
    kind: "ALWAYS_WITH" | "NEVER_WITH";
    ifSelectors: string[];
    thenSelectors: string[];
    dates?: string[];
  };
  const [rulesDraft, setRulesDraft] = useState<RuleDraft[]>([]);
  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [ruleModalError, setRuleModalError] = useState<string | null>(null);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [deleteRuleTargetId, setDeleteRuleTargetId] = useState<string | null>(null);
  const [ruleName, setRuleName] = useState("");
  const [ruleKind, setRuleKind] = useState<"ALWAYS_WITH" | "NEVER_WITH">("ALWAYS_WITH");
  const [ruleIfSelectors, setRuleIfSelectors] = useState<string[]>([]);
  const [ruleThenSelectors, setRuleThenSelectors] = useState<string[]>([]);
  const [ruleDates, setRuleDates] = useState<string[]>([]);
  const [ifQuery, setIfQuery] = useState("");
  const [thenQuery, setThenQuery] = useState("");
  const ifQueryInputRef = useRef<HTMLInputElement | null>(null);
  const thenQueryInputRef = useRef<HTMLInputElement | null>(null);
  const [infeasibleModal, setInfeasibleModal] = useState<{
    open: boolean;
    message: string;
    hints: InfeasibilityHints | null;
    solverAlerts: SolverAlertItem[];
  }>({ open: false, message: "", hints: null, solverAlerts: [] });
  const [solverRelaxationAlerts, setSolverRelaxationAlerts] = useState<unknown[]>(() =>
    Array.isArray(initialSolverAlerts) ? initialSolverAlerts : [],
  );
  const [viewMode, setViewMode] = useState<"standard" | "calendar" | "mine">("standard");
  /** Vista principale del configuratore (griglia tabellare vs settimane). */
  const [configGridView, setConfigGridView] = useState<"standard" | "calendar">("standard");
  /** Filtro ruolo professionale (solo visualizzazione elenco e chip). */
  const [configRoleFilter, setConfigRoleFilter] = useState("");
  const [configGridZoomIdx, setConfigGridZoomIdx] = useState(3);
  const configGridZoom = CONFIG_GRID_ZOOM_LEVELS[configGridZoomIdx];
  const [previewZoomIdx, setPreviewZoomIdx] = useState(3);
  const previewZoom = SCHEDULE_PREVIEW_ZOOM_LEVELS[previewZoomIdx];
  const memberPopupBaselineRef = useRef<string>("");
  const previewStandardTableRef = useRef<HTMLDivElement | null>(null);
  const previewCalendarRef = useRef<HTMLDivElement | null>(null);
  const previewMineTableRef = useRef<HTMLDivElement | null>(null);
  const [memberDiscardConfirmOpen, setMemberDiscardConfirmOpen] = useState(false);
  const [memberResetConfirmOpen, setMemberResetConfirmOpen] = useState(false);
  const [memberUseOrgColor, setMemberUseOrgColor] = useState(false);
  const [memberVacationDaysDraft, setMemberVacationDaysDraft] = useState(0);
  const [memberExtraAvailabilityDraft, setMemberExtraAvailabilityDraft] = useState(false);

  useEffect(() => {
    setSolverRelaxationAlerts(Array.isArray(initialSolverAlerts) ? initialSolverAlerts : []);
  }, [initialSolverAlerts]);

  useEffect(() => {
    const raw = (scheduleRules ?? {}) as { coPresenceRules?: unknown };
    const list = Array.isArray(raw.coPresenceRules) ? raw.coPresenceRules : [];
    const normalized = list
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
      .map((r) => ({
        id: String(r.id || crypto.randomUUID()),
        name: String(r.name || "Regola"),
        kind: r.kind === "NEVER_WITH" ? ("NEVER_WITH" as const) : ("ALWAYS_WITH" as const),
        ifSelectors: Array.isArray(r.ifSelectors)
          ? r.ifSelectors.map(String).filter(Boolean)
          : Array.isArray(r.ifMemberIds)
            ? r.ifMemberIds.map((id) => `MEMBER:${String(id)}`).filter(Boolean)
            : [],
        thenSelectors: Array.isArray(r.thenSelectors)
          ? r.thenSelectors.map(String).filter(Boolean)
          : Array.isArray(r.thenMemberIds)
            ? r.thenMemberIds.map((id) => `MEMBER:${String(id)}`).filter(Boolean)
            : [],
        dates: Array.isArray(r.dates) ? r.dates.map(String).filter(Boolean) : undefined,
      }))
      .filter((r) => r.ifSelectors.length && r.thenSelectors.length);
    setRulesDraft(normalized);
  }, [scheduleRules]);

  useEffect(() => {
    if (!ruleModalOpen) return;
    if (!ifQuery.trim()) return;
    ifQueryInputRef.current?.focus();
  }, [ifQuery, ruleModalOpen]);

  useEffect(() => {
    if (!ruleModalOpen) return;
    if (!thenQuery.trim()) return;
    thenQueryInputRef.current?.focus();
  }, [thenQuery, ruleModalOpen]);

  const roleOptions = useMemo(() => {
    const set = new Set<string>();
    for (const m of members) {
      const roles = parseProfessionalRoles(m.professionalRole ?? "");
      for (const r of roles) set.add(r);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [members]);

  const selectorOptions = useMemo(() => {
    const out: Array<{ key: string; label: string; kind: "ROLE" | "MEMBER"; color?: string | null }> = [];
    for (const r of roleOptions) out.push({ key: `ROLE:${r}`, label: `Ruolo: ${r}`, kind: "ROLE" });
    for (const m of members) out.push({ key: `MEMBER:${m.id}`, label: m.label, kind: "MEMBER", color: m.memberColor });
    return out;
  }, [members, roleOptions]);

  function selectorLabel(sel: string): string {
    if (sel.startsWith("ROLE:")) return `Ruolo: ${sel.slice("ROLE:".length)}`;
    if (sel.startsWith("MEMBER:")) {
      const id = sel.slice("MEMBER:".length);
      return members.find((m) => m.id === id)?.label ?? `Persona: ${id}`;
    }
    return sel;
  }

  function selectorColor(sel: string): string | null {
    if (!sel.startsWith("MEMBER:")) return null;
    const id = sel.slice("MEMBER:".length);
    return members.find((m) => m.id === id)?.memberColor ?? null;
  }

  function openRuleModal(ruleId: string | null) {
    setRuleModalError(null);
    if (!ruleId) {
      setEditingRuleId(null);
      setRuleName("");
      setRuleKind("ALWAYS_WITH");
      setRuleIfSelectors([]);
      setRuleThenSelectors([]);
      setRuleDates([]);
      setIfQuery("");
      setThenQuery("");
      setRuleModalOpen(true);
      return;
    }
    const r = rulesDraft.find((x) => x.id === ruleId);
    if (!r) return;
    setEditingRuleId(r.id);
    setRuleName(r.name);
    setRuleKind(r.kind);
    setRuleIfSelectors(r.ifSelectors);
    setRuleThenSelectors(r.thenSelectors);
    setRuleDates(r.dates ?? []);
    setIfQuery("");
    setThenQuery("");
    setRuleModalOpen(true);
  }

  async function saveAllRules(nextRules: RuleDraft[], fromModal = false) {
    if (!canEditRules) {
      const msg = "Le regole turno si possono modificare solo quando il turno è in bozza.";
      if (fromModal) setRuleModalError(msg); else showToast("error", msg);
      return false;
    }
    setLoadingKey("rules");
    if (fromModal) setRuleModalError(null);
    try {
      const cleaned = nextRules
        .map((r) => ({
          id: r.id,
          name: r.name.trim(),
          kind: r.kind,
          ifSelectors: [...new Set(r.ifSelectors)].filter(Boolean),
          thenSelectors: [...new Set(r.thenSelectors)].filter(Boolean),
          dates: r.dates && r.dates.length ? [...new Set(r.dates)].filter(Boolean).sort() : undefined,
        }))
        .filter((r) => r.name.length >= 2 && r.ifSelectors.length && r.thenSelectors.length);
      const res = await fetch(`/api/schedules/${scheduleId}/rules`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ coPresenceRules: cleaned }),
      });
      const rawText = await res.text().catch(() => "");
      let payload: { error?: string } = {};
      try { payload = JSON.parse(rawText) as { error?: string }; } catch { /* not json */ }
      if (!res.ok) {
        const msg = payload.error ?? `Errore ${res.status}: ${rawText.slice(0, 200) || "risposta non valida"}`;
        if (fromModal) setRuleModalError(msg); else showToast("error", msg);
        return false;
      }
      setRulesDraft(cleaned);
      showToast("success", "Regole salvate.");
      router.refresh();
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (fromModal) setRuleModalError(msg); else showToast("error", msg);
      return false;
    } finally {
      setLoadingKey(null);
    }
  }

  const dates = useMemo(() => {
    if (startDate && endDate && endDate >= startDate) {
      const out: string[] = [];
      const d = new Date(`${startDate}T00:00:00.000Z`);
      const end = new Date(`${endDate}T00:00:00.000Z`);
      while (d <= end) {
        out.push(d.toISOString().slice(0, 10));
        d.setUTCDate(d.getUTCDate() + 1);
      }
      return out;
    }
    const dim = daysInMonth(year, month);
    return Array.from({ length: dim }, (_, i) => `${year}-${pad(month)}-${pad(i + 1)}`);
  }, [endDate, month, startDate, year]);

  const days = dates.map((dateStr) => {
    const dt = new Date(`${dateStr}T00:00:00.000Z`);
    return {
      dateStr,
      day: dt.getUTCDate(),
      weekday: new Intl.DateTimeFormat("it-IT", { weekday: "short" }).format(dt),
    };
  });

  const previewCalendarWeekRows = useMemo(() => buildSchedulePreviewCalendarWeekRows(dates), [dates]);

  const unavailSet = useMemo(() => {
    const s = new Set<string>();
    for (const u of monthlyUnavailable) {
      if (u.date && u.type === "UNAVAILABLE_DATE") s.add(`${u.memberId}|${u.date}`);
    }
    return s;
  }, [monthlyUnavailable]);

  const unavailShiftSet = useMemo(() => {
    const s = new Set<string>();
    for (const u of monthlyUnavailable) {
      if (u.date && u.type === "UNAVAILABLE_SHIFT" && u.shiftTypeId) {
        s.add(`${u.memberId}|${u.date}|${u.shiftTypeId}`);
      }
    }
    return s;
  }, [monthlyUnavailable]);

  const unavailByMemberDate = useMemo(() => {
    const m = new Map<string, string>();
    for (const u of monthlyUnavailable) {
      if (u.type !== "UNAVAILABLE_DATE") continue;
      if (!u.date) continue;
      m.set(`${u.memberId}|${u.date}`, u.id);
    }
    return m;
  }, [monthlyUnavailable]);

  const requiredDateSet = useMemo(() => {
    const s = new Set<string>();
    for (const u of monthlyUnavailable) {
      if (u.type === "REQUIRED_DATE" && u.date) s.add(`${u.memberId}|${u.date}`);
    }
    return s;
  }, [monthlyUnavailable]);

  /** Almeno due REQUIRED_SHIFT (obbligo turno) per stesso membro e data: il solver consente più turni quel giorno. */
  const multiRequiredShiftDaySet = useMemo(() => {
    const counts = new Map<string, number>();
    for (const u of monthlyUnavailable) {
      if (u.type !== "REQUIRED_SHIFT" || !u.date) continue;
      const k = `${u.memberId}|${u.date}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const s = new Set<string>();
    for (const [k, n] of counts) {
      if (n >= 2) s.add(k);
    }
    return s;
  }, [monthlyUnavailable]);

  const overlapByMemberDate = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of assignments) {
      const k = assignmentDayPersonKey(a);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  }, [assignments]);

  const byCell = useMemo(() => {
    const m = new Map<string, GridAssignment[]>();
    for (const a of assignments) {
      const k = `${a.date}|${a.shiftTypeId}`;
      const list = m.get(k) ?? [];
      list.push(a);
      m.set(k, list);
    }
    return m;
  }, [assignments]);

  const gridAssignments = useMemo(() => {
    if (!configRoleFilter) return assignments;
    return assignments.filter((a) => {
      if (a.isGuest) {
        return parseProfessionalRoles(a.guestProfessionalRole ?? "").includes(configRoleFilter);
      }
      const m = members.find((x) => x.id === a.memberId);
      if (!m) return false;
      return parseProfessionalRoles(m.professionalRole).includes(configRoleFilter);
    });
  }, [assignments, configRoleFilter, members]);

  const byCellDisplay = useMemo(() => {
    const m = new Map<string, GridAssignment[]>();
    for (const a of gridAssignments) {
      const k = `${a.date}|${a.shiftTypeId}`;
      const list = m.get(k) ?? [];
      list.push(a);
      m.set(k, list);
    }
    return m;
  }, [gridAssignments]);

  const membersForSidebar = useMemo(() => {
    if (!configRoleFilter) return members;
    return members.filter((m) => parseProfessionalRoles(m.professionalRole).includes(configRoleFilter));
  }, [members, configRoleFilter]);

  const extraPeopleForSidebar = useMemo(() => {
    if (!configRoleFilter) return extraPeople;
    return extraPeople.filter((p) => parseProfessionalRoles(p.professionalRole).includes(configRoleFilter));
  }, [extraPeople, configRoleFilter]);

  const countByCell = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of assignments) {
      const k = `${a.date}|${a.shiftTypeId}`;
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  }, [assignments]);

  /** Celle giorno×turno con meno assegnati di `minStaff` (solo giorni attivi per quel turno). */
  const understaffedCells = useMemo(() => {
    const keys = new Set<string>();
    const rows: { key: string; dateStr: string; shiftName: string; assigned: number; min: number }[] = [];
    for (const d of days) {
      const dateStr = d.dateStr;
      for (const st of shiftTypes) {
        if (!shiftActive(dateStr, st)) continue;
        const assigned = countByCell.get(`${dateStr}|${st.id}`) ?? 0;
        if (assigned < st.minStaff) {
          const key = `${dateStr}|${st.id}`;
          keys.add(key);
          rows.push({ key, dateStr, shiftName: st.name, assigned, min: st.minStaff });
        }
      }
    }
    rows.sort((a, b) => `${a.dateStr}|${a.shiftName}`.localeCompare(`${b.dateStr}|${b.shiftName}`, "it"));
    return { keys, rows };
  }, [days, shiftTypes, countByCell, holidayList]);

  const understaffedDates = useMemo(() => {
    const s = new Set<string>();
    for (const r of understaffedCells.rows) s.add(r.dateStr);
    return s;
  }, [understaffedCells.rows]);

  /** Controlli/alert griglia: solo dopo «Genera turni» e con almeno un'assegnazione (non su griglia vuota). */
  const showGridControls = useMemo(() => {
    if (assignments.length === 0) return false;
    return Boolean(lastAutoGenerateAt) || assignments.some((a) => a.isAutoGenerated === true);
  }, [assignments, lastAutoGenerateAt]);

  const roleCompositionIssues = useMemo(() => {
    if (!showGridControls) {
      return { keys: new Set<string>(), rows: [] as ReturnType<typeof scanRoleCompositionIssues>["rows"] };
    }
    const membersById = new Map(members.map((m) => [m.id, { id: m.id, professionalRole: m.professionalRole }]));
    return scanRoleCompositionIssues({
      dates,
      shiftTypes,
      isShiftActive: (dateStr, st) => shiftActive(dateStr, st as ShiftTypeCol),
      assignments: assignments.map((a) => ({
        date: a.date,
        shiftTypeId: a.shiftTypeId,
        memberId: a.memberId,
        isGuest: a.isGuest,
        guestProfessionalRole: a.guestProfessionalRole,
      })),
      membersById,
    });
  }, [showGridControls, dates, shiftTypes, assignments, members, holidayList]);

  const roleCompositionDates = useMemo(() => {
    const s = new Set<string>();
    for (const r of roleCompositionIssues.rows) s.add(r.dateStr);
    return s;
  }, [roleCompositionIssues.rows]);

  /** Griglia già compilata dal motore almeno una volta → azione principale = rigenera. */
  const isRegenerateMode = useMemo(() => {
    return Boolean(lastAutoGenerateAt) || assignments.some((a) => a.isAutoGenerated === true);
  }, [assignments, lastAutoGenerateAt]);

  const riepilogoPerPersona = useMemo(() => {
    return reportSummary.memberRows.map((r) => {
      const worked = new Set(assignments.filter((a) => a.memberId === r.memberId).map((a) => a.date));
      let freeDays = 0;
      for (const dateStr of dates) {
        if (!worked.has(dateStr)) freeDays++;
      }
      const freeWeekend = countFreeFullWeekends(dates, worked);
      return { ...r, freeDays, freeWeekend };
    });
  }, [reportSummary.memberRows, assignments, dates]);

  const coverageOverAlerts = useMemo(
    () => reportSummary.coverageAlerts.filter((a) => a.kind === "OVERSTAFFED"),
    [reportSummary.coverageAlerts],
  );

  const staleAssignmentCellKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const a of assignments) {
      const st = shiftTypes.find((s) => s.id === a.shiftTypeId);
      if (st && !shiftActive(a.date, st)) keys.add(`${a.date}|${a.shiftTypeId}`);
    }
    return keys;
  }, [assignments, shiftTypes, holidayList]);

  const relaxationHighlights = useMemo(
    () => buildSolverRelaxationCellHighlights(solverRelaxationAlerts),
    [solverRelaxationAlerts],
  );

  const solverRuleAlerts = useMemo(() => {
    const raw = Array.isArray(solverRelaxationAlerts) ? solverRelaxationAlerts : [];
    return raw.filter((a) => {
      if (!isSolverRelaxationAlert(a)) return false;
      const t = String((a as { type?: unknown }).type);
      return (
        t === "DOW_RULE_RELAXED" ||
        t === "ALWAYS_WITH_RELAXED" ||
        t === "NEVER_WITH_RELAXED" ||
        t === "REQ_DATE_MISS" ||
        t === "REQ_SHIFT_MISS"
      );
    });
  }, [solverRelaxationAlerts]);

  const solverContractAlerts = useMemo(() => {
    const raw = Array.isArray(solverRelaxationAlerts) ? solverRelaxationAlerts : [];
    return raw.filter((a) => {
      if (!isSolverRelaxationAlert(a)) return false;
      const t = String((a as { type?: unknown }).type);
      return (
        t === "CONTRACT_CAP_MONTH" ||
        t === "CONTRACT_CAP_NIGHTS" ||
        t === "CONTRACT_CAP_SAT" ||
        t === "CONTRACT_CAP_SUN" ||
        t === "CONTRACT_CAP_WEEKEND" ||
        t === "EXTRA_AVAIL_OVER_CAP" ||
        t === "EXTRA_AVAIL_UNDER_CAP"
      );
    });
  }, [solverRelaxationAlerts]);

  const unifiedGridIssues = useMemo(() => {
    if (!showGridControls) {
      return {
        days: [] as ReturnType<typeof buildUnifiedGridIssues>["days"],
        byCellKey: new Map() as ReturnType<typeof buildUnifiedGridIssues>["byCellKey"],
        personByAssignmentId: new Map() as ReturnType<typeof buildUnifiedGridIssues>["personByAssignmentId"],
        problemCount: 0,
      };
    }

    const roleByCell = new Map(roleCompositionIssues.rows.map((r) => [r.key, r]));
    const overByCell = new Map<string, (typeof coverageOverAlerts)[number]>();
    for (const a of coverageOverAlerts) {
      overByCell.set(`${a.date}|${a.shiftTypeId}`, a);
    }

    const coverageCells: CellCoverageInput[] = [];
    for (const d of days) {
      const dateStr = d.dateStr;
      for (const st of shiftTypes) {
        const cellKey = `${dateStr}|${st.id}`;
        const assigned = countByCell.get(cellKey) ?? 0;
        const active = shiftActive(dateStr, st);
        const stale = !active && assigned > 0;
        if (!active && !stale) continue;

        const roleIssue = roleByCell.get(cellKey);
        const over = overByCell.get(cellKey);
        const under = active && assigned < st.minStaff;
        if (!roleIssue && !under && !stale && !over) continue;

        coverageCells.push({
          dateStr,
          shiftTypeId: st.id,
          shiftName: st.name,
          assigned,
          minStaff: st.minStaff,
          maxStaff: st.maxStaff,
          missingRoles: roleIssue?.missingRoles,
          stale,
          overstaffed: Boolean(over),
        });
      }
    }

    const personIssues: PersonIssueDraft[] = [];
    for (const a of assignments) {
      const st = shiftTypes.find((x) => x.id === a.shiftTypeId);
      if (st && !shiftActive(a.date, st)) {
        personIssues.push({
          assignmentId: a.id,
          memberLabel: a.memberLabel,
          dateStr: a.date,
          shiftTypeId: a.shiftTypeId,
          kind: "stale_shift",
          variant: "error",
        });
        continue;
      }
      if (
        !a.isGuest &&
        memberHadNightOnDate(a.memberId, shiftDateAddIso(a.date, -1), assignments, shiftTypes)
      ) {
        personIssues.push({
          assignmentId: a.id,
          memberLabel: a.memberLabel,
          dateStr: a.date,
          shiftTypeId: a.shiftTypeId,
          kind: "rest_after_night",
          variant: "error",
          nightDate: shiftDateAddIso(a.date, -1),
        });
        continue;
      }
      const k = assignmentDayPersonKey(a);
      const overlap = (overlapByMemberDate.get(k) ?? 0) > 1;
      const unavailable =
        !a.isGuest &&
        (unavailSet.has(`${a.memberId}|${a.date}`) ||
          unavailShiftSet.has(`${a.memberId}|${a.date}|${a.shiftTypeId}`));
      if (unavailable) {
        personIssues.push({
          assignmentId: a.id,
          memberLabel: a.memberLabel,
          dateStr: a.date,
          shiftTypeId: a.shiftTypeId,
          kind: "unavailable",
          variant: "error",
        });
        continue;
      }
      if (!a.isGuest && noHolidayWorkMemberIds.has(a.memberId) && festivoDateSet.has(a.date)) {
        personIssues.push({
          assignmentId: a.id,
          memberLabel: a.memberLabel,
          dateStr: a.date,
          shiftTypeId: a.shiftTypeId,
          kind: "holiday",
          variant: "error",
        });
        continue;
      }
      if (overlap && !a.isGuest && multiRequiredShiftDaySet.has(`${a.memberId}|${a.date}`)) {
        personIssues.push({
          assignmentId: a.id,
          memberLabel: a.memberLabel,
          dateStr: a.date,
          shiftTypeId: a.shiftTypeId,
          kind: "multi_required",
          variant: "warning",
        });
        continue;
      }
      if (overlap) {
        personIssues.push({
          assignmentId: a.id,
          memberLabel: a.memberLabel,
          dateStr: a.date,
          shiftTypeId: a.shiftTypeId,
          kind: "overlap",
          variant: "error",
        });
        continue;
      }
      if (!a.isGuest && relaxationHighlights.memberDateKeys.has(`${a.memberId}|${a.date}`)) {
        personIssues.push({
          assignmentId: a.id,
          memberLabel: a.memberLabel,
          dateStr: a.date,
          shiftTypeId: a.shiftTypeId,
          kind: "solver",
          variant: "error",
          customMessage: `${a.memberLabel.trim()} avviso motore su questa data`,
        });
      }
    }

    return buildUnifiedGridIssues({
      shiftTypes: shiftTypes.map((s) => ({ id: s.id, name: s.name })),
      coverageCells,
      personIssues,
    });
  }, [
    showGridControls,
    roleCompositionIssues.rows,
    coverageOverAlerts,
    days,
    shiftTypes,
    countByCell,
    holidayList,
    assignments,
    overlapByMemberDate,
    unavailSet,
    unavailShiftSet,
    noHolidayWorkMemberIds,
    festivoDateSet,
    multiRequiredShiftDaySet,
    relaxationHighlights.memberDateKeys,
  ]);

  useEffect(() => {
    if (reportAutoOpenedRef.current) return;
    if (!showGridControls || unifiedGridIssues.problemCount <= 0) return;
    reportAutoOpenedRef.current = true;
    setReportOpen(true);
    setReportAccordions((prev) => ({ ...prev, errori: true }));
  }, [showGridControls, unifiedGridIssues.problemCount]);

  const memberById = useMemo(() => {
    const m = new Map<string, MemberOpt>();
    for (const x of members) m.set(x.id, x);
    return m;
  }, [members]);

  const riepilogoAllPeople = useMemo(() => {
    const rows: Array<{
      id: string;
      label: string;
      isExtra: boolean;
      rowColor: string | null;
      professionalRole: string;
      shiftCount: number;
      nightCount: number;
      satCount: number;
      festiveCount: number;
      hoursTotal: number;
      freeDays: number;
    }> = riepilogoPerPersona.map((r) => ({
      id: `m:${r.memberId}`,
      label: r.label,
      isExtra: false,
      rowColor: memberById.get(r.memberId)?.memberColor ?? null,
      professionalRole: memberById.get(r.memberId)?.professionalRole ?? "",
      shiftCount: r.shiftCount,
      nightCount: r.nightCount,
      satCount: r.satCount,
      festiveCount: r.festiveCount,
      hoursTotal: r.hoursTotal,
      freeDays: r.freeDays,
    }));

    for (const er of reportSummary.extraRows) {
      const worked = new Set(
        assignments
          .filter(
            (a) =>
              a.isGuest &&
              `g:${(a.guestLabel ?? a.memberLabel).trim()}|${a.guestColor ?? ""}` === er.key,
          )
          .map((a) => a.date),
      );
      let freeDays = 0;
      for (const dateStr of dates) {
        if (!worked.has(dateStr)) freeDays++;
      }
      const ep = extraPeople.find((p) => p.label === er.label && p.color === er.color);
      rows.push({
        id: `e:${er.key}`,
        label: er.label,
        isExtra: true,
        rowColor: er.color,
        professionalRole: ep?.professionalRole ?? "",
        shiftCount: er.shiftCount,
        nightCount: 0,
        satCount: 0,
        festiveCount: 0,
        hoursTotal: er.hoursTotal,
        freeDays,
      });
    }

    rows.sort((a, b) => a.label.localeCompare(b.label, "it"));
    return rows;
  }, [riepilogoPerPersona, reportSummary.extraRows, assignments, dates, memberById, extraPeople]);

  const previewMemberColorById = useMemo(() => {
    const m = new Map<string, SchedulePreviewMemberColor>();
    for (const x of members) m.set(x.id, { memberColor: x.memberColor });
    return m;
  }, [members]);

  function chipColorsForAssignment(a: GridAssignment) {
    if (a.isGuest) {
      const c = a.guestColor ?? "#6b7280";
      return { stdBg: `${c}20`, stdColor: c, previewBg: `${c}1f`, previewColor: c };
    }
    const m = memberById.get(a.memberId);
    const stdColor = m?.memberColor ?? "#1f2937";
    return {
      stdBg: m?.memberColor ? `${m.memberColor}20` : `${a.shiftTypeColor}40`,
      stdColor,
      previewBg: m?.memberColor ? `${m.memberColor}1f` : `${a.shiftTypeColor}2a`,
      previewColor: stdColor,
    };
  }

  const myMember = useMemo(
    () => (currentUserId ? members.find((m) => m.userId === currentUserId) ?? null : null),
    [currentUserId, members],
  );

  const myAssignments = useMemo(() => {
    if (!myMember) return [] as GridAssignment[];
    return assignments
      .filter((a) => a.memberId === myMember.id)
      .sort((a, b) => `${a.date}|${a.shiftTypeName}`.localeCompare(`${b.date}|${b.shiftTypeName}`));
  }, [assignments, myMember]);

  const memberPopupDirty = useMemo(() => {
    if (!memberPopupOpen || !selectedMemberId) return false;
    const cur = serializeMemberPopupState(
      memberVacationDaysDraft,
      memberExtraAvailabilityDraft,
      memberUseOrgColor,
      memberColorDraft,
      memberDayOff,
      memberShiftOff,
      memberDayMust,
      memberShiftMust,
      dates,
      shiftTypes,
    );
    return cur !== memberPopupBaselineRef.current;
  }, [
    memberPopupOpen,
    selectedMemberId,
    memberVacationDaysDraft,
    memberExtraAvailabilityDraft,
    memberUseOrgColor,
    memberColorDraft,
    memberDayOff,
    memberShiftOff,
    memberDayMust,
    memberShiftMust,
    dates,
    shiftTypes,
  ]);

  useBeforeUnloadWhen(memberPopupDirty);

  const myHours = useMemo(
    () =>
      myAssignments.reduce((acc, a) => {
        const st = shiftTypes.find((s) => s.id === a.shiftTypeId);
        if (!st) return acc;
        const [sh, sm] = st.startTime.split(":").map(Number);
        const [eh, em] = st.endTime.split(":").map(Number);
        const startMin = sh * 60 + sm;
        let endMin = eh * 60 + em;
        if (endMin <= startMin) endMin += 24 * 60;
        return acc + (endMin - startMin) / 60;
      }, 0),
    [myAssignments, shiftTypes],
  );

  function downloadMyIcs() {
    if (!myMember) return;
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Turny//MyShifts//IT"];
    for (const a of myAssignments) {
      const st = shiftTypes.find((s) => s.id === a.shiftTypeId);
      if (!st) continue;
      const start = `${a.date.replaceAll("-", "")}T${st.startTime.replace(":", "")}00`;
      const end = `${a.date.replaceAll("-", "")}T${st.endTime.replace(":", "")}00`;
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:${a.id}@turny`);
      lines.push(`DTSTAMP:${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`);
      lines.push(`DTSTART:${start}`);
      lines.push(`DTEND:${end}`);
      lines.push(`SUMMARY:Turno - ${st.name}`);
      lines.push(`DESCRIPTION:${myMember.label}`);
      lines.push("END:VEVENT");
    }
    lines.push("END:VCALENDAR");
    const blob = new Blob([lines.join("\r\n")], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `turni-${myMember.label.replaceAll(" ", "-").toLowerCase()}.ics`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function downloadGeneralIcs() {
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Turny//GeneralSchedule//IT", "CALSCALE:GREGORIAN"];
    const sortedCells = [...byCell.entries()].sort(([a], [b]) => a.localeCompare(b, "it"));
    const dtstamp = `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`;
    for (const [key, cell] of sortedCells) {
      if (!cell.length) continue;
      const [dateStr, shiftTypeId] = key.split("|");
      const st = shiftTypes.find((s) => s.id === shiftTypeId);
      if (!st) continue;
      if (!shiftActive(dateStr, st)) continue;
      const start = `${dateStr.replaceAll("-", "")}T${st.startTime.replace(":", "")}00`;
      let endDate = dateStr;
      if (st.endTime <= st.startTime) endDate = addUtcDaysIso(dateStr, 1);
      const end = `${endDate.replaceAll("-", "")}T${st.endTime.replace(":", "")}00`;

      const names = cell
        .map((a) => {
          if (a.isGuest) return `${a.guestLabel ?? a.memberLabel} (Extra)`;
          const role = memberById.get(a.memberId)?.professionalRole?.trim();
          return role ? `${a.memberLabel} (${role})` : a.memberLabel;
        })
        .sort((a, b) => a.localeCompare(b, "it"));
      const summary = `${st.name} (${cell.length}/${st.minStaff})`;
      const description = [`Turno: ${st.name}`, `Data: ${formatDateIt(dateStr)}`, "", "Persone:", ...names.map((n) => `- ${n}`)].join("\n");

      lines.push("BEGIN:VEVENT");
      lines.push(`UID:${scheduleId}-${dateStr}-${shiftTypeId}@turny`);
      lines.push(`DTSTAMP:${dtstamp}`);
      lines.push(`DTSTART:${start}`);
      lines.push(`DTEND:${end}`);
      lines.push(`SUMMARY:${escapeIcsText(summary)}`);
      lines.push(`DESCRIPTION:${escapeIcsText(description)}`);
      lines.push(`CATEGORIES:${escapeIcsText(st.name)}`);
      lines.push("END:VEVENT");
    }
    lines.push("END:VCALENDAR");
    const blob = new Blob([lines.join("\r\n")], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const slug = (periodLabel ?? `${year}-${String(month).padStart(2, "0")}`).replaceAll(/\s+/g, "-").toLowerCase();
    a.download = `turni-generale-${slug}.ics`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function printPreviewTablePdf() {
    const node =
      viewMode === "mine"
        ? previewMineTableRef.current
        : viewMode === "calendar"
          ? previewCalendarRef.current
          : previewStandardTableRef.current;
    if (!node) {
      showToast("error", "Nessuna tabella disponibile da stampare.");
      return;
    }
    const rawTitle = `Calendario ${calendarName ?? ""} ${periodLabel ?? ""}`.trim();
    const title = escapeHtml(rawTitle || "Turni");
    const frame = document.createElement("iframe");
    frame.style.position = "fixed";
    frame.style.right = "0";
    frame.style.bottom = "0";
    frame.style.width = "0";
    frame.style.height = "0";
    frame.style.border = "0";
    frame.setAttribute("aria-hidden", "true");
    document.body.appendChild(frame);
    const doc = frame.contentDocument;
    if (!doc) {
      document.body.removeChild(frame);
      showToast("error", "Impossibile preparare la stampa.");
      return;
    }
    doc.open();
    const bodyClass =
      viewMode === "calendar"
        ? "print-calendar"
        : viewMode === "mine"
          ? "print-mine"
          : "print-standard";
    doc.write(`
      <!doctype html>
      <html>
        <head>
          <meta charset="utf-8" />
          <title>${title}</title>
          <style>
            @page { margin: 10mm; }
            body { font-family: Arial, sans-serif; margin: 16px; color: #111; }
            body.print-calendar { margin: 0; }
            h1 { font-size: 16px; margin: 0 0 10px; }
            .small { font-size: 12px; color: #555; margin: 0 0 12px; }
            table { width: 100%; border-collapse: collapse; table-layout: fixed; }
            th, td { border: 1px solid #d5d7da; padding: 6px; vertical-align: top; font-size: 12px; }
            th { background: #f7f7f7; }
            .d-flex, .d-inline-flex { display: inline-flex; }
            .d-flex { display: flex; }
            .flex-wrap { flex-wrap: wrap; }
            .align-items-center { align-items: center; }
            .align-content-start { align-content: flex-start; }
            .justify-content-between { justify-content: space-between; }
            .gap-1 { gap: 4px; }
            .gap-2 { gap: 8px; }
            .d-grid { display: grid; }
            .rounded-2 { border-radius: 0.375rem; }
            .rounded-3 { border-radius: 0.5rem; }
            .border { border: 1px solid #d5d7da; }
            .p-2 { padding: 8px; }
            .px-1 { padding-left: 4px; padding-right: 4px; }
            .px-3 { padding-left: 10px; padding-right: 10px; }
            .py-2 { padding-top: 6px; padding-bottom: 6px; }
            .mt-1 { margin-top: 4px; }
            .mb-0 { margin-bottom: 0; }
            .mb-2 { margin-bottom: 8px; }
            .fw-semibold { font-weight: 600; }
            .text-secondary { color: #6c757d; }
            .bg-white { background: #fff; }
            .badge { display: inline-block; padding: 2px 6px; border-radius: 999px; font-size: 11px; border: 1px solid #d5d7da; }
            .col-12, .col-md-6, .col-xl-4 { width: auto; }
            .row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
            /* Vista calendario: una riga = una settimana (7 colonne) */
            body.print-calendar .preview-calendar-weeks {
              display: block;
            }
            body.print-calendar .calendar-dow-header.d-grid {
              display: grid !important;
              grid-template-columns: repeat(7, minmax(0, 1fr)) !important;
              gap: 2mm !important;
              font-size: 9px !important;
              margin-bottom: 2mm !important;
            }
            body.print-calendar .calendar-week-row {
              display: grid !important;
              grid-template-columns: repeat(7, minmax(0, 1fr)) !important;
              gap: 2mm !important;
              align-items: stretch;
              break-inside: avoid;
              page-break-inside: avoid;
              margin-bottom: 3mm !important;
            }
            body.print-calendar .calendar-day-cell {
              min-width: 0;
              break-inside: avoid;
              page-break-inside: avoid;
            }
            body.print-calendar .calendar-day-cell--empty {
              visibility: hidden;
              min-height: 1mm;
            }
            body.print-calendar .calendar-day-cell > .rounded-3 {
              min-height: auto !important;
              height: auto !important;
              overflow: visible;
              display: flex;
              flex-direction: column;
            }
            body.print-calendar .calendar-day-cell > .rounded-3 > .d-grid.gap-1 {
              flex: 1 1 auto;
              gap: 3px !important;
            }
            body.print-calendar .calendar-day-cell .small.fw-semibold {
              font-size: 10px !important;
              line-height: 1.2;
            }
            body.print-calendar .calendar-day-cell .rounded-2 {
              padding: 3px 5px !important;
              font-size: 9px !important;
              line-height: 1.2;
            }
            body.print-calendar h1 { font-size: 13px; margin: 0 0 4px; }
            body.print-calendar > .small { font-size: 10px; margin: 0 0 5px; }
          </style>
        </head>
        <body class="${bodyClass}">
          <h1>${title}</h1>
          <p class="small">Stampa visualizzazione turni (${viewMode === "mine" ? "I miei turni" : viewMode === "calendar" ? "Calendario" : "Standard"})</p>
          ${node.outerHTML}
        </body>
      </html>
    `);
    doc.close();
    const w = frame.contentWindow;
    if (!w) {
      document.body.removeChild(frame);
      showToast("error", "Impossibile avviare la stampa.");
      return;
    }
    const cleanup = () => {
      window.setTimeout(() => {
        if (frame.parentNode) frame.parentNode.removeChild(frame);
      }, 300);
    };
    w.onafterprint = cleanup;
    w.focus();
    w.print();
    cleanup();
  }

  function extraRolesValid(raw: string): boolean {
    return parseProfessionalRoles(raw).length > 0;
  }

  function closeExtraPopup() {
    setCellAddOpen(null);
    setEditingExtraId(null);
    setGuestNameDraft("");
    setGuestColorDraft("#6b7280");
    setExtraRoleDraft("");
  }

  function openExtraEditPopup(extraId: string) {
    const p = extraPeople.find((x) => x.id === extraId);
    if (!p || !canEdit) return;
    setEditingExtraId(extraId);
    setCellAddOpen(null);
    setGuestNameDraft(p.label);
    setGuestColorDraft(p.color.match(/^#[0-9A-Fa-f]{6}$/) ? p.color : "#6b7280");
    setExtraRoleDraft(p.professionalRole);
  }

  async function updateExtraPerson() {
    if (!editingExtraId) return;
    const trimmed = guestNameDraft.trim();
    if (!canEdit || !trimmed || !extraRolesValid(extraRoleDraft)) return;

    const normalized = trimmed.replace(/\s+/g, " ").toLowerCase();
    const matchesMember = members.some((m) => (m.label ?? "").trim().replace(/\s+/g, " ").toLowerCase() === normalized);
    if (matchesMember) {
      showToast("error", "Questo nome coincide con una persona in anagrafica.");
      return;
    }
    const dup = extraPeople.some(
      (p) => p.id !== editingExtraId && p.label.replace(/\s+/g, " ").toLowerCase() === normalized,
    );
    if (dup) {
      showToast("error", "Esiste già un extra con questo nome.");
      return;
    }

    const color = guestColorDraft.match(/^#[0-9A-Fa-f]{6}$/) ? guestColorDraft : "#6b7280";
    setLoadingKey(`extra-edit-${editingExtraId}`);
    const res = await fetch(`/api/schedules/${scheduleId}/extra-people`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: editingExtraId,
        label: trimmed,
        color,
        professionalRole: extraRoleDraft.trim(),
      }),
    });
    const payload = (await res.json()) as { error?: string };
    setLoadingKey(null);
    if (!res.ok) {
      showToast("error", payload.error ?? "Errore salvataggio");
      return;
    }
    closeExtraPopup();
    showToast("success", "Extra aggiornato.");
    router.refresh();
  }

  async function saveExtraPopup() {
    if (editingExtraId) await updateExtraPerson();
    else await addExtraFromCellPopup();
  }

  async function addExtraFromCellPopup() {
    if (!cellAddOpen) return;
    const trimmed = guestNameDraft.trim();
    if (!canEdit || !trimmed || !extraRolesValid(extraRoleDraft)) return;

    const normalized = trimmed.replace(/\s+/g, " ").toLowerCase();
    const matchesMember = members.some((m) => (m.label ?? "").trim().replace(/\s+/g, " ").toLowerCase() === normalized);
    if (matchesMember) {
      showToast("error", "Questa persona esiste già in anagrafica: trascinala dalla lista.");
      return;
    }

    const color = guestColorDraft.match(/^#[0-9A-Fa-f]{6}$/) ? guestColorDraft : "#6b7280";
    const existing = extraPeople.find((p) => p.label.replace(/\s+/g, " ").toLowerCase() === normalized);

    setLoadingKey(`${cellAddOpen.date}|${cellAddOpen.shiftTypeId}|extra`);
    let extraId = existing?.id;
    if (!extraId) {
      const createRes = await fetch(`/api/schedules/${scheduleId}/extra-people`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: trimmed, color, professionalRole: extraRoleDraft.trim() }),
      });
      const createPayload = (await createRes.json()) as { error?: string; extraPerson?: { id: string } };
      if (!createRes.ok) {
        setLoadingKey(null);
        showToast("error", createPayload.error ?? "Errore salvataggio extra");
        return;
      }
      extraId = createPayload.extraPerson?.id;
      if (!extraId) {
        setLoadingKey(null);
        showToast("error", "Risposta non valida");
        return;
      }
    }

    const assignRes = await fetch(`/api/schedules/${scheduleId}/assignments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: cellAddOpen.date,
        shiftTypeId: cellAddOpen.shiftTypeId,
        extraPersonId: extraId,
      }),
    });
    const assignPayload = (await assignRes.json()) as { error?: string };
    setLoadingKey(null);
    if (!assignRes.ok) {
      showToast("error", assignPayload.error ?? "Errore salvataggio");
      return;
    }
    closeExtraPopup();
    showToast("success", "Extra aggiunto.");
    router.refresh();
  }

  async function assignExtraPerson(date: string, shiftTypeId: string, extraPersonId: string) {
    if (!canEdit || !extraPersonId) return;
    setLoadingKey(`${date}|${shiftTypeId}|extra`);
    const res = await fetch(`/api/schedules/${scheduleId}/assignments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date, shiftTypeId, extraPersonId }),
    });
    const payload = (await res.json()) as { error?: string };
    setLoadingKey(null);
    if (!res.ok) {
      showToast("error", payload.error ?? "Errore salvataggio");
      return;
    }
    setCellAddOpen(null);
    showToast("success", "Extra assegnato.");
    router.refresh();
  }

  async function addAssignment(date: string, shiftTypeId: string, memberId: string) {
    if (!canEdit || !memberId) return;
    setLoadingKey(`${date}|${shiftTypeId}|add`);
    const res = await fetch(`/api/schedules/${scheduleId}/assignments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date, shiftTypeId, memberId }),
    });
    const payload = (await res.json()) as { error?: string };
    setLoadingKey(null);
    if (!res.ok) {
      showToast("error", payload.error ?? "Errore salvataggio");
      return;
    }
    setCellAddOpen(null);
    showToast("success", "Salvato.");
    router.refresh();
  }

  async function exportConfigBundle() {
    if (!canEdit) return;
    setLoadingKey("export");
    try {
      const res = await fetch(`/api/schedules/${scheduleId}/config-bundle`);
      const data = (await res.json()) as { error?: string; version?: number; calendarName?: string };
      setLoadingKey(null);
      if (!res.ok) {
        showToast("error", data.error ?? "Esportazione non riuscita");
        return;
      }
      if (data.version !== 1) {
        showToast("error", "Risposta esportazione non valida.");
        return;
      }
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
      const nameRaw = typeof data.calendarName === "string" ? data.calendarName : "turno";
      const safe = nameRaw.replaceAll(/[^\w.-]+/g, "-").slice(0, 80);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `turno-config-${safe}-${scheduleId.slice(0, 8)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      showToast("success", "Configurazione esportata.");
    } catch {
      setLoadingKey(null);
      showToast("error", "Errore durante l’esportazione.");
    }
  }

  function openImportPicker() {
    importFileRef.current?.click();
  }

  function onImportFilePicked(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const text = String(reader.result ?? "");
        const json = JSON.parse(text) as unknown;
        if (!json || typeof json !== "object" || (json as { version?: unknown }).version !== 1) {
          showToast("error", "File non valido (serve versione 1).");
          return;
        }
        setImportBundle(json);
        setImportReplaceCalendarRules(false);
        setImportModalOpen(true);
      } catch {
        showToast("error", "JSON non leggibile.");
      }
    };
    reader.readAsText(file, "UTF-8");
  }

  async function confirmConfigImport() {
    if (!importBundle) return;
    setImportLoading(true);
    try {
      const res = await fetch(`/api/schedules/${scheduleId}/config-bundle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmReplace: true,
          replaceCalendarRules: importReplaceCalendarRules,
          bundle: importBundle,
        }),
      });
      const payload = (await res.json()) as { error?: string; imported?: { assignments: number } };
      setImportLoading(false);
      if (!res.ok) {
        showToast("error", payload.error ?? "Import non riuscito");
        return;
      }
      setImportModalOpen(false);
      setImportBundle(null);
      showToast("success", `Import completato (${payload.imported?.assignments ?? 0} assegnazioni).`);
      router.refresh();
    } catch {
      setImportLoading(false);
      showToast("error", "Errore di rete durante l’import.");
    }
  }

  async function removeAssignment(id: string) {
    setLoadingKey(`${id}|del`);
    const res = await fetch(`/api/shift-assignments/${id}`, { method: "DELETE" });
    const payload = (await res.json()) as { error?: string };
    setLoadingKey(null);
    setDeleteId(null);
    if (!res.ok) {
      showToast("error", payload.error ?? "Errore eliminazione");
      return;
    }
    showToast("success", "Salvato.");
    router.refresh();
  }


  async function generateAuto(regenerate: boolean) {
    if (!canEdit) return;
    setLoadingKey("generate");
    try {
      const res = await fetch(`/api/schedules/${scheduleId}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ regenerate }),
        signal: AbortSignal.timeout(120_000),
      });
      let payload: {
        error?: string;
        created?: number;
        removedAuto?: number;
        regenerated?: boolean;
        alerts?: { type: string; message?: string }[];
        impossible?: boolean;
        schedulerStatus?: string;
        hints?: InfeasibilityHints;
        solverAlerts?: SolverAlertItem[];
        solverMeta?: SolverMetaPayload | null;
      } = {};
      try {
        payload = (await res.json()) as typeof payload;
      } catch {
        showToast("error", res.ok ? "Risposta generazione non valida." : `Errore HTTP ${res.status}`);
        return;
      }
      if (!res.ok) {
        const impossible = Boolean(payload.impossible || payload.schedulerStatus === "INFEASIBLE");
        if (impossible) {
          setInfeasibleModal({
            open: true,
            message:
              payload.error ??
              "Nessuna soluzione possibile con i vincoli attuali (copertura, indisponibilità, massimali, riposi).",
            hints: payload.hints ?? null,
            solverAlerts: Array.isArray(payload.solverAlerts) ? payload.solverAlerts : [],
          });
          return;
        }
        showToast("error",
          payload.error ??
            (res.status === 504
              ? "Timeout: la generazione ha impiegato troppo tempo. Verifica il servizio Python (uvicorn) e riprova."
              : "Errore generazione automatica"),
        );
        return;
      }
      const created = payload.created ?? 0;
      const removedAuto = payload.removedAuto ?? 0;
      const metaHint = solverMetaHint(payload.solverMeta);
      if (regenerate) {
        if (created === 0 && removedAuto === 0) {
          showToast(
            "success",
            `Rigenerazione completata: nessun turno automatico da sostituire (controlla vincoli o copertura già piena).${metaHint}`,
          );
        } else {
          showToast(
            "success",
            `Rigenerazione completata: ${removedAuto} turni automatici sostituiti, ${created} nuove assegnazioni.${metaHint}`,
          );
        }
      } else if (created === 0) {
        showToast(
          "success",
          `Generazione completata: nessun nuovo turno aggiunto (griglia già coperta o vincoli bloccano nuovi slot).${metaHint}`,
        );
      } else {
        showToast("success", `Generazione completata: ${created} assegnazioni create e salvate.${metaHint}`);
      }
      const genAlerts = Array.isArray(payload.alerts) ? payload.alerts : [];
      setSolverRelaxationAlerts(genAlerts);
      if (hasUserVisibleSolverRelaxation(genAlerts)) {
        setReportOpen(true);
      }
      router.refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("abort") || msg.includes("AbortError") || msg.includes("The operation was aborted")) {
        showToast("error",
          "Timeout generazione (oltre 2 minuti). Controlla che uvicorn su turny-scheduler sia avviato e che SCHEDULER_SERVICE_URL sia corretto in .env.",
        );
      } else {
        showToast("error", msg || "Generazione non riuscita.");
      }
    } finally {
      setLoadingKey(null);
    }
  }

  async function clearAllAssignments() {
    setLoadingKey("clear");
    const res = await fetch(`/api/schedules/${scheduleId}/assignments`, { method: "DELETE" });
    const payload = (await res.json()) as { error?: string };
    setLoadingKey(null);
    setClearOpen(false);
    if (!res.ok) {
      showToast("error", payload.error ?? "Errore svuotamento");
      return;
    }
    setSolverRelaxationAlerts([]);
    showToast("success", "Turno svuotato.");
    router.refresh();
  }

  async function publishSchedule() {
    if (!canManageSchedule) return;
    setLoadingKey("publish");
    const res = await fetch(`/api/schedules/${scheduleId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "PUBLISHED" }),
    });
    const payload = (await res.json().catch(() => ({}))) as { error?: string };
    setLoadingKey(null);
    if (!res.ok) {
      showToast("error", payload.error ?? "Pubblicazione non riuscita");
      return;
    }
    showToast("success", "Turno pubblicato.");
    router.refresh();
  }

  function closeMemberPopup(force: boolean) {
    if (!force && memberPopupDirty) {
      setMemberDiscardConfirmOpen(true);
      return;
    }
    setMemberPopupOpen(false);
    setMemberDiscardConfirmOpen(false);
  }

  function openMemberPopup(memberId: string) {
    setSelectedMemberId(memberId);
    const member = memberById.get(memberId);
    const overrideRaw = member?.calendarColorOverride;
    const hasCalendarOverride = Boolean(overrideRaw && /^#[0-9A-Fa-f]{6}$/.test(overrideRaw));
    setMemberUseOrgColor(!hasCalendarOverride);
    const colorInit =
      hasCalendarOverride && overrideRaw
        ? overrideRaw
        : member?.memberColor && /^#[0-9A-Fa-f]{6}$/.test(member.memberColor)
          ? member.memberColor
          : "#3B8BD4";
    const dayOff: Record<string, boolean> = {};
    const shiftOff: Record<string, boolean> = {};
    const dayMust: Record<string, boolean> = {};
    const shiftMust: Record<string, boolean> = {};
    const baseDayOff: Record<string, boolean> = {};
    const baseShiftOff: Record<string, boolean> = {};
    for (const d of days) {
      const dow = utcDayOfWeek(d.dateStr);
      const blockedKeys = member?.baseBlockedShiftKeys ?? [];
      const activeSts = shiftTypes.filter((st) => shiftActive(d.dateStr, st));
      const hasBaseDay =
        activeSts.length > 0 && activeSts.every((st) => blockedKeys.includes(`${dow}|${st.id}`));
      const hasMonthlyDay = unavailByMemberDate.has(`${memberId}|${d.dateStr}`);
      const hasGenericDayUnlock = monthlyUnavailable.some((u) => {
        if (u.memberId !== memberId || u.date !== d.dateStr || u.type !== "CUSTOM") return false;
        return String(u.note ?? "").trim() === "GENERIC_DAY_UNLOCK";
      });
      const hasMonthlyReqDay = monthlyUnavailable.some(
        (u) => u.memberId === memberId && u.date === d.dateStr && u.type === "REQUIRED_DATE",
      );
      const hasAnyMonthlyReqShift = activeSts.some((st) =>
        monthlyUnavailable.some(
          (u) =>
            u.memberId === memberId &&
            u.date === d.dateStr &&
            u.type === "REQUIRED_SHIFT" &&
            u.shiftTypeId === st.id,
        ),
      );
      const dayUnavail = hasMonthlyReqDay ? false : (hasBaseDay && !hasGenericDayUnlock) || hasMonthlyDay;
      dayOff[d.dateStr] = dayUnavail;
      dayMust[d.dateStr] = hasMonthlyReqDay && !hasAnyMonthlyReqShift;
      baseDayOff[d.dateStr] = hasBaseDay;
      const wholeDayOff = dayOff[d.dateStr];
      for (const st of shiftTypes) {
        const item = monthlyUnavailable.find(
          (u) => u.memberId === memberId && u.date === d.dateStr && u.type === "UNAVAILABLE_SHIFT" && u.shiftTypeId === st.id,
        );
        const hasMonthlyReqShift = monthlyUnavailable.some(
          (u) => u.memberId === memberId && u.date === d.dateStr && u.type === "REQUIRED_SHIFT" && u.shiftTypeId === st.id,
        );
        const hasBaseShift = blockedKeys.includes(`${dow}|${st.id}`);
        const hasShiftUnlock = monthlyUnavailable.some((u) => {
          if (u.memberId !== memberId || u.date !== d.dateStr || u.type !== "CUSTOM") return false;
          return String(u.note ?? "").trim() === "GENERIC_SHIFT_UNLOCK" && u.shiftTypeId === st.id;
        });
        const key = `${d.dateStr}|${st.id}`;
        let so = wholeDayOff || (hasBaseShift && !hasShiftUnlock) || Boolean(item);
        if (hasMonthlyReqShift) so = false;
        shiftOff[key] = so;
        shiftMust[key] = hasMonthlyReqShift;
        baseShiftOff[key] = hasBaseShift;
      }
    }
    const vacInit = member?.vacationDays ?? 0;
    const extraInit = member?.extraAvailability ?? false;
    memberPopupBaselineRef.current = serializeMemberPopupState(
      vacInit,
      extraInit,
      !hasCalendarOverride,
      colorInit,
      dayOff,
      shiftOff,
      dayMust,
      shiftMust,
      dates,
      shiftTypes,
    );
    setMemberVacationDaysDraft(vacInit);
    setMemberExtraAvailabilityDraft(extraInit);
    setMemberColorDraft(colorInit);
    setMemberDayOff(dayOff);
    setMemberShiftOff(shiftOff);
    setMemberDayMust(dayMust);
    setMemberShiftMust(shiftMust);
    setMemberBaseDayOff(baseDayOff);
    setMemberBaseShiftOff(baseShiftOff);
    setMemberPopupOpen(true);
    setMemberDiscardConfirmOpen(false);
  }

  function toggleDay(date: string) {
    const dayBase = memberBaseDayOff[date];
    const off = memberDayOff[date];
    const must = memberDayMust[date];
    let nOff = off;
    let nMust = must;

    if (dayBase) {
      if (off && !must) {
        nOff = false;
        nMust = false;
      } else if (!off && !must) {
        nOff = false;
        nMust = true;
      } else {
        nOff = true;
        nMust = false;
      }
    } else {
      if (!off && !must) {
        nOff = false;
        nMust = true;
      } else if (!off && must) {
        nOff = true;
        nMust = false;
      } else {
        nOff = false;
        nMust = false;
      }
    }

    flushSync(() => {
      setMemberDayOff((prev) => ({ ...prev, [date]: nOff }));
      setMemberDayMust((prev) => ({ ...prev, [date]: nMust }));

      const activeSts = shiftTypes.filter((s) => shiftActive(date, s));

      if (nOff) {
        setMemberShiftOff((prev) => {
          const u = { ...prev };
          for (const st of activeSts) u[`${date}|${st.id}`] = true;
          return u;
        });
        setMemberShiftMust((prev) => {
          const u = { ...prev };
          for (const st of activeSts) u[`${date}|${st.id}`] = false;
          return u;
        });
      } else if (nMust && !nOff) {
        /** DEVE giorno: almeno una fascia a scelta (REQUIRED_DATE), fasce neutre senza DEVE singole. */
        setMemberShiftOff((prev) => {
          const u = { ...prev };
          for (const st of activeSts) u[`${date}|${st.id}`] = false;
          return u;
        });
        setMemberShiftMust((prev) => {
          const u = { ...prev };
          for (const st of activeSts) u[`${date}|${st.id}`] = false;
          return u;
        });
      } else if (!nOff && !nMust && (off || must)) {
        setMemberShiftOff((prev) => {
          const u = { ...prev };
          for (const st of activeSts) u[`${date}|${st.id}`] = false;
          return u;
        });
        setMemberShiftMust((prev) => {
          const u = { ...prev };
          for (const st of activeSts) u[`${date}|${st.id}`] = false;
          return u;
        });
      }
    });
  }

  function popupShiftTypesForSlot(dateStr: string, slot: WeeklySlot) {
    return activeShiftTypesForSlotOnDate(shiftTypes, slot, dateStr, holidayList, (ds, st) =>
      shiftActive(ds, st as ShiftTypeCol),
    );
  }

  function toggleSlot(date: string, slot: WeeklySlot) {
    const sts = popupShiftTypesForSlot(date, slot);
    if (!sts.length) return;

    const rep = sts[0]!;
    const repKey = `${date}|${rep.id}`;
    const base = memberBaseShiftOff[repKey];
    const off = memberShiftOff[repKey];
    const must = memberShiftMust[repKey];
    let nOff = off;
    let nMust = must;

    if (base) {
      if (off && !must) {
        nOff = false;
        nMust = false;
      } else if (!off && !must) {
        nOff = false;
        nMust = true;
      } else {
        nOff = true;
        nMust = false;
      }
    } else {
      if (!off && !must) {
        nOff = false;
        nMust = true;
      } else if (!off && must) {
        nOff = true;
        nMust = false;
      } else {
        nOff = false;
        nMust = false;
      }
    }

    const nextShiftOff = { ...memberShiftOff };
    const nextShiftMust = { ...memberShiftMust };
    for (const st of sts) {
      nextShiftOff[`${date}|${st.id}`] = nOff;
      nextShiftMust[`${date}|${st.id}`] = nMust;
    }
    const nextDayOff = syncMemberDayOffFromShifts(date, nextShiftOff, nextShiftMust, shiftTypes, shiftActive);
    let nextDayMust = memberDayMust[date] ?? false;
    if (nextDayOff) {
      nextDayMust = false;
    } else if (dateHasSlotMust(date, nextShiftOff, nextShiftMust, shiftTypes, shiftActive)) {
      nextDayMust = false;
    } else if (nMust && !nOff) {
      nextDayMust = false;
    }

    flushSync(() => {
      setMemberShiftOff(nextShiftOff);
      setMemberShiftMust(nextShiftMust);
      setMemberDayOff((prev) => ({ ...prev, [date]: nextDayOff }));
      setMemberDayMust((prev) => ({ ...prev, [date]: nextDayMust }));
    });
  }

  function slotTileClass(dateStr: string, slot: WeeklySlot): string {
    const sts = popupShiftTypesForSlot(dateStr, slot);
    if (!sts.length) return "schedule-member-shift-na";
    const dayBase = memberBaseDayOff[dateStr];
    const dayOff = memberDayOff[dateStr];
    const dayMust = memberDayMust[dateStr];
    const dayGenericUnlocked = dayBase && !dayOff && !dayMust;
    let anyRed = false;
    let anyMust = false;
    let anyBypass = false;
    for (const st of sts) {
      const key = `${dateStr}|${st.id}`;
      const active = memberShiftOff[key];
      const base = memberBaseShiftOff[key];
      const smust = memberShiftMust[key];
      if (active && !smust) anyRed = true;
      if (!active && smust && (base || dayGenericUnlocked)) return "schedule-member-must-generic-bypass-btn";
      if (!active && smust) anyMust = true;
      if (!active && !smust && (base || dayGenericUnlocked)) anyBypass = true;
    }
    if (anyMust) return "btn-success";
    if (anyRed) return "btn-danger";
    if (anyBypass) return "schedule-member-generic-bypass-btn";
    if (dayMust && !dayOff) return "schedule-member-day-must-slot-btn";
    return "btn-outline-success";
  }

  function toggleShift(date: string, shiftTypeId: string) {
    const st = shiftTypes.find((s) => s.id === shiftTypeId);
    if (st && !shiftActive(date, st)) return;
    const key = `${date}|${shiftTypeId}`;
    const base = memberBaseShiftOff[key];
    const off = memberShiftOff[key];
    const must = memberShiftMust[key];
    let nOff = off;
    let nMust = must;

    if (base) {
      if (off && !must) {
        nOff = false;
        nMust = false;
      } else if (!off && !must) {
        nOff = false;
        nMust = true;
      } else {
        nOff = true;
        nMust = false;
      }
    } else {
      if (!off && !must) {
        nOff = false;
        nMust = true;
      } else if (!off && must) {
        nOff = true;
        nMust = false;
      } else {
        nOff = false;
        nMust = false;
      }
    }

    const nextShiftOff = { ...memberShiftOff, [key]: nOff };
    const nextShiftMust = { ...memberShiftMust, [key]: nMust };
    const nextDayOff = syncMemberDayOffFromShifts(date, nextShiftOff, nextShiftMust, shiftTypes, shiftActive);
    let nextDayMust = memberDayMust[date] ?? false;
    if (nextDayOff) {
      nextDayMust = false;
    } else if (dateHasSlotMust(date, nextShiftOff, nextShiftMust, shiftTypes, shiftActive)) {
      nextDayMust = false;
    } else if (nMust && !nOff) {
      nextDayMust = false;
    }

    flushSync(() => {
      setMemberShiftOff(nextShiftOff);
      setMemberShiftMust(nextShiftMust);
      setMemberDayOff((prev) => ({ ...prev, [date]: nextDayOff }));
      setMemberDayMust((prev) => ({ ...prev, [date]: nextDayMust }));
    });
  }

  /** Ripristina nello stato locale solo i vincoli dalla scheda membro (senza modifiche di periodo). */
  function applyAvailabilityFromGenericOnly() {
    if (!selectedMemberId) return;
    const member = memberById.get(selectedMemberId);
    const dayOff: Record<string, boolean> = {};
    const shiftOff: Record<string, boolean> = {};
    const dayMust: Record<string, boolean> = {};
    const shiftMust: Record<string, boolean> = {};
    const baseDayOff: Record<string, boolean> = {};
    const baseShiftOff: Record<string, boolean> = {};
    for (const d of days) {
      const dow = utcDayOfWeek(d.dateStr);
      const blockedKeys = member?.baseBlockedShiftKeys ?? [];
      const activeSts = shiftTypes.filter((st) => shiftActive(d.dateStr, st));
      const hasBaseDay =
        activeSts.length > 0 && activeSts.every((st) => blockedKeys.includes(`${dow}|${st.id}`));
      dayOff[d.dateStr] = hasBaseDay;
      dayMust[d.dateStr] = false;
      baseDayOff[d.dateStr] = hasBaseDay;
      const wholeDayOff = dayOff[d.dateStr];
      for (const st of shiftTypes) {
        const hasBaseShift = blockedKeys.includes(`${dow}|${st.id}`);
        const k = `${d.dateStr}|${st.id}`;
        shiftOff[k] = wholeDayOff || hasBaseShift;
        shiftMust[k] = false;
        baseShiftOff[k] = hasBaseShift;
      }
    }
    setMemberDayOff(dayOff);
    setMemberShiftOff(shiftOff);
    setMemberDayMust(dayMust);
    setMemberBaseDayOff(baseDayOff);
    setMemberBaseShiftOff(baseShiftOff);
    setMemberShiftMust(shiftMust);
    setMemberResetConfirmOpen(false);
  }

  async function saveMemberPopup() {
    if (!selectedMemberId) return;
    setLoadingKey("member-color");
    const colorRes = await fetch(`/api/calendar-members/${selectedMemberId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        color: memberUseOrgColor ? null : memberColorDraft,
        vacationDays: memberVacationDaysDraft,
      }),
    });
    const colorPayload = (await colorRes.json()) as { error?: string };
    if (!colorRes.ok) {
      setLoadingKey(null);
      showToast("error", colorPayload.error ?? "Errore salvataggio colore");
      return;
    }

    for (const d of days) {
      if (!memberDayMust[d.dateStr] || memberDayOff[d.dateStr]) continue;
      const activeSts = shiftTypes.filter((st) => shiftActive(d.dateStr, st));
      if (activeSts.length === 0) continue;
      const allOff = activeSts.every((st) => memberShiftOff[`${d.dateStr}|${st.id}`]);
      if (allOff) {
        setLoadingKey(null);
        showToast("error", "Con DEVE giornata serve almeno un turno disponibile quel giorno.");
        return;
      }
    }

    const items: (
      | { type: "UNAVAILABLE_DATE" | "REQUIRED_DATE"; date: string }
      | { type: "UNAVAILABLE_SHIFT" | "REQUIRED_SHIFT"; date: string; shiftTypeId: string }
      | { type: "CUSTOM"; note: "GENERIC_DAY_UNLOCK"; date: string }
      | { type: "CUSTOM"; note: "GENERIC_SHIFT_UNLOCK"; date: string; shiftTypeId: string }
    )[] = [];
    for (const d of days) {
      if (memberDayOff[d.dateStr]) items.push({ type: "UNAVAILABLE_DATE", date: d.dateStr });
      if (!memberDayOff[d.dateStr] && memberDayMust[d.dateStr]) items.push({ type: "REQUIRED_DATE", date: d.dateStr });
      if (memberBaseDayOff[d.dateStr] && !memberDayOff[d.dateStr]) {
        items.push({ type: "CUSTOM", note: "GENERIC_DAY_UNLOCK", date: d.dateStr });
      }
      for (const st of shiftTypes) {
        if (!shiftActive(d.dateStr, st)) continue;
        const k = `${d.dateStr}|${st.id}`;
        if (memberShiftOff[k]) items.push({ type: "UNAVAILABLE_SHIFT", date: d.dateStr, shiftTypeId: st.id });
        if (!memberShiftOff[k] && memberShiftMust[k]) items.push({ type: "REQUIRED_SHIFT", date: d.dateStr, shiftTypeId: st.id });
        const dayCoversGenericShifts = memberBaseDayOff[d.dateStr] && !memberDayOff[d.dateStr];
        if (
          memberBaseShiftOff[k] &&
          !memberShiftOff[k] &&
          !memberDayOff[d.dateStr] &&
          !dayCoversGenericShifts
        ) {
          items.push({
            type: "CUSTOM",
            note: "GENERIC_SHIFT_UNLOCK",
            date: d.dateStr,
            shiftTypeId: st.id,
          });
        }
      }
    }

    const checkedDeveCells = new Set<string>();
    for (const item of items) {
      if (item.type !== "REQUIRED_SHIFT" || !item.shiftTypeId) continue;
      const cellKey = `${item.date}|${item.shiftTypeId}`;
      if (checkedDeveCells.has(cellKey)) continue;
      checkedDeveCells.add(cellKey);
      const st = shiftTypes.find((s) => s.id === item.shiftTypeId);
      const cap = st?.maxStaff;
      if (cap == null) continue;
      const ids = new Set<string>();
      for (const u of monthlyUnavailable) {
        if (u.type !== "REQUIRED_SHIFT" || u.date !== item.date || u.shiftTypeId !== item.shiftTypeId) continue;
        if (u.memberId === selectedMemberId) continue;
        ids.add(u.memberId);
      }
      ids.add(selectedMemberId);
      if (ids.size > cap) {
        setLoadingKey(null);
        showToast("error",
          `Per ${formatDateIt(item.date)} · ${st?.name ?? "?"} ci sono al massimo ${cap} posti: con questo DEVE risultano ${ids.size} persone obbligate sullo stesso turno.`,
        );
        return;
      }
    }

    const constraintsRes = await fetch(`/api/schedules/${scheduleId}/monthly-constraints`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        memberId: selectedMemberId,
        items,
        extraAvailability: memberExtraAvailabilityDraft,
      }),
    });
    const constraintsPayload = (await constraintsRes.json()) as { error?: string };
    setLoadingKey(null);
    if (!constraintsRes.ok) {
      showToast("error", constraintsPayload.error ?? "Errore salvataggio disponibilita");
      return;
    }
    showToast("success", "Salvato.");
    closeMemberPopup(true);
    router.refresh();
  }

  async function moveAssignment(assignmentId: string, date: string, shiftTypeId: string) {
    setLoadingKey("move");
    const res = await fetch(`/api/shift-assignments/${assignmentId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date, shiftTypeId }),
    });
    const payload = (await res.json()) as { error?: string };
    setLoadingKey(null);
    if (!res.ok) {
      showToast("error", payload.error ?? "Errore spostamento");
      return;
    }
    showToast("success", "Salvato.");
    router.refresh();
  }

  function getAssignmentIssueDetails(a: GridAssignment): { message: string; variant: "error" | "warning" } | null {
    if (!showGridControls) return null;
    return unifiedGridIssues.personByAssignmentId.get(a.id) ?? null;
  }

  function chipClass(a: GridAssignment) {
    const d = getAssignmentIssueDetails(a);
    if (d?.variant === "warning") return "border border-warning border-2";
    if (d?.variant === "error") return "border border-danger border-2";
    return "border border-0";
  }

  function cellIssueTitle(dateStr: string, shiftTypeId: string, fallback?: string): string | undefined {
    if (!showGridControls) return fallback;
    const tip = cellIssuesTooltip(unifiedGridIssues.byCellKey.get(`${dateStr}|${shiftTypeId}`));
    return tip ?? fallback;
  }

  function setDragGhost(e: DragEvent, label: string) {
    const ghost = document.createElement("div");
    ghost.textContent = label;
    ghost.style.position = "absolute";
    ghost.style.top = "-9999px";
    ghost.style.left = "-9999px";
    ghost.style.padding = "6px 10px";
    ghost.style.borderRadius = "8px";
    ghost.style.background = "#ffffff";
    ghost.style.border = "1px solid #1f7a3f";
    ghost.style.color = "#1f7a3f";
    ghost.style.fontSize = "12px";
    ghost.style.fontWeight = "600";
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 12, 12);
    window.setTimeout(() => {
      if (ghost.parentNode) ghost.parentNode.removeChild(ghost);
    }, 0);
  }

  function renderAssignmentChip(a: GridAssignment, forCalendar?: boolean) {
    const { stdBg, stdColor } = chipColorsForAssignment(a);
    const issueDetail = getAssignmentIssueDetails(a);
    const issue = issueDetail?.message ?? null;
    const issueIsWarning = issueDetail?.variant === "warning";
    const cellTip = cellIssueTitle(a.date, a.shiftTypeId);
    const chipTitle = issue ?? cellTip ?? a.memberLabel;
    return (
      <div
        key={a.id}
        className={`d-inline-flex align-items-center rounded-2 ${forCalendar ? "gap-1 px-2 py-1 config-cal-chip" : "gap-2 px-3 py-2"} ${chipClass(a)}`}
        style={{
          backgroundColor: stdBg,
          borderColor:
            issueIsWarning ? "#ffc107" : issueDetail?.variant === "error" ? "#dc3545" : undefined,
          maxWidth: "100%",
          cursor: canEdit ? "grab" : "default",
        }}
        title={chipTitle}
        draggable={canEdit}
        onClick={(e) => e.stopPropagation()}
        onDragStart={(e) => {
          e.dataTransfer.setData("application/x-assignment-id", a.id);
          e.dataTransfer.effectAllowed = "move";
          setDragging(true);
          setDragGhost(e, a.memberLabel);
        }}
        onDragEnd={() => {
          setDragging(false);
          setHoverCellKey(null);
        }}
      >
        {a.isGuest ? (
          <span className="badge rounded-pill text-bg-secondary align-self-center" style={{ fontSize: 9 }}>
            Extra
          </span>
        ) : null}
        <span
          className={`small fw-semibold text-truncate ${forCalendar ? "config-cal-chip-label" : ""}`}
          style={{
            color: stdColor,
            maxWidth: forCalendar ? "100%" : 120,
            flex: forCalendar ? "1 1 0" : undefined,
          }}
          title={chipTitle}
        >
          {a.memberLabel}
        </span>
        {issue ? (
          <span
            className={`small fw-semibold ${issueIsWarning ? "text-warning-emphasis" : "text-danger"}`}
            style={{ fontSize: 11 }}
            title={issue}
          >
            !
          </span>
        ) : null}
        {canEdit ? (
          <button
            type="button"
            className="border-0 bg-transparent d-inline-flex align-items-center justify-content-center"
            aria-label="Rimuovi"
            disabled={loadingKey !== null}
            onClick={() => setDeleteId(a.id)}
            style={{ width: 18, height: 18, color: "#b42318", borderRadius: "50%" }}
          >
            <span style={{ fontSize: 14, lineHeight: 1 }}>✕</span>
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div>
      {canManageSchedule && !canEdit ? (
        <p className="small text-warning mb-0 mt-2">
          <strong>Genera turni</strong> e le modifiche alla griglia sono solo in <strong>bozza</strong>: qui il periodo è{" "}
          {scheduleStatus === "PUBLISHED" ? "pubblicato" : "archiviato"}. Ogni calendario segue gli stessi criteri; ciò che cambia è lo{" "}
          <strong>stato di questo turno</strong>, non il calendario di appartenenza.
        </p>
      ) : null}

      <section id="configuratore" className="mt-4">
      {shiftTypes.length === 0 ? (
        <div className="alert alert-warning border mb-0" role="status">
          Nessun tipo turno attivo: apri il calendario dalla home organizzazione, sezione «Tipi di turno», e crea o riattiva almeno un turno.
          Senza tipi di turno la griglia non è disponibile; il pulsante «Genera turni» resta disattivato finché non ce n’è almeno uno.
        </div>
      ) : (
      <>
      <div className="row g-3 mb-1 align-items-center">
        <div className="col-12 col-xl-2 d-none d-xl-block" aria-hidden="true" />
        <div className="col-12 col-xl-10 min-w-0">
          <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mt-3 mb-3">
        <div className="d-flex flex-wrap align-items-center gap-2">
          <button
            type="button"
            className={`btn btn-sm ${configGridView === "standard" ? "btn-success" : "btn-outline-success"}`}
            onClick={() => setConfigGridView("standard")}
            aria-pressed={configGridView === "standard"}
          >
            <Image
              src="/badge.svg"
              alt=""
              width={20}
              height={20}
              style={{ marginRight: 8, filter: configGridView === "standard" ? "brightness(0) invert(1)" : "none" }}
            />
            Standard
          </button>
          <button
            type="button"
            className={`btn btn-sm ${configGridView === "calendar" ? "btn-success" : "btn-outline-success"}`}
            onClick={() => setConfigGridView("calendar")}
            aria-pressed={configGridView === "calendar"}
          >
            <Image
              src="/icon-calendar.svg"
              alt=""
              width={20}
              height={20}
              style={{ marginRight: 8, filter: configGridView === "calendar" ? "brightness(0) invert(1)" : "none" }}
            />
            Calendario
          </button>
          <label className="small text-secondary text-nowrap mb-0 d-flex align-items-center gap-1" htmlFor="config-role-filter">
            Ruolo
            <select
              id="config-role-filter"
              className="form-select form-select-sm"
              style={{ width: "auto", minWidth: 140 }}
              value={configRoleFilter}
              onChange={(e) => setConfigRoleFilter(e.target.value)}
              title={
                roleOptions.length === 0
                  ? "Nessun ruolo professionale definito sulle persone del calendario"
                  : "Mostra solo persone e assegnazioni con questo ruolo"
              }
              disabled={roleOptions.length === 0}
            >
              <option value="">Tutti</option>
              {roleOptions.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="d-flex flex-wrap align-items-center gap-2">
          <button
            type="button"
            className="btn btn-sm btn-outline-success turny-icon-btn d-inline-flex align-items-center justify-content-center px-2"
            aria-label="Riduci zoom griglia"
            title="Riduci zoom griglia"
            disabled={configGridZoomIdx <= 0}
            onClick={() => setConfigGridZoomIdx((i) => Math.max(0, i - 1))}
          >
            <Image
              src="/zoom_out_24dp_1F1F1F_FILL0_wght400_GRAD0_opsz24.svg"
              alt=""
              width={18}
              height={18}
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline-success turny-icon-btn d-inline-flex align-items-center justify-content-center px-2"
            aria-label="Ingrandisci zoom griglia"
            title="Ingrandisci zoom griglia"
            disabled={configGridZoomIdx >= CONFIG_GRID_ZOOM_LEVELS.length - 1}
            onClick={() => setConfigGridZoomIdx((i) => Math.min(CONFIG_GRID_ZOOM_LEVELS.length - 1, i + 1))}
          >
            <Image
              src="/zoom_in_24dp_1F1F1F_FILL0_wght400_GRAD0_opsz24.svg"
              alt=""
              width={18}
              height={18}
              aria-hidden="true"
            />
          </button>
          {canManageSchedule ? <ScheduleExcelExportButton scheduleId={scheduleId} /> : null}
          {(canManageSchedule || canEdit) && (
            <button className="btn btn-sm btn-outline-secondary" onClick={() => setPreviewOpen(true)} disabled={loadingKey !== null}>
              Visualizza
            </button>
          )}
          {canEdit ? (
            <button
              type="button"
              className="btn btn-sm btn-success"
              onClick={() => {
                if (isRegenerateMode) setRegenerateConfirmOpen(true);
                else void generateAuto(false);
              }}
              disabled={loadingKey !== null || shiftTypes.length === 0}
              title={
                shiftTypes.length === 0
                  ? "Serve almeno un tipo turno attivo nel calendario (pagina Calendario → Tipi di turno)."
                  : isRegenerateMode
                    ? "Ricalcola i turni automatici; le assegnazioni inserite a mano restano fisse."
                    : undefined
              }
            >
              {loadingKey === "generate"
                ? isRegenerateMode
                  ? "Rigenerazione..."
                  : "Generazione..."
                : isRegenerateMode
                  ? "Rigenera turni"
                  : "Genera turni"}
            </button>
          ) : null}
        </div>
          </div>
        </div>
      </div>
      <div className="row g-3 align-items-stretch">
        <div className="col-12 col-md-4 col-xl-2">
          <div
            style={{
              position: "sticky",
              top: "0.75rem",
              zIndex: 10,
              maxHeight: "calc(100vh - 1.5rem)",
              overflowY: "auto",
            }}
          >
            <section className="card shadow-none">
              <div className="card-body px-2 px-xl-3 py-3 pt-xl-2">
              <h2 className="h6 fw-semibold mb-3 mt-1">Persone</h2>
              {configRoleFilter && membersForSidebar.length === 0 && extraPeopleForSidebar.length === 0 ? (
                <p className="small text-secondary mb-0">Nessuna persona con il ruolo selezionato.</p>
              ) : null}
              <div className="d-grid gap-1 mb-1">
                {membersForSidebar.map((m) => (
                  <div key={m.id} className="position-relative">
                  <button
                    type="button"
                    className="btn btn-sm text-start w-100 py-2 px-3"
                    style={
                      {
                        border: `1px solid ${m.memberColor ?? "#1f7a3f"}`,
                        backgroundColor:
                          memberPopupOpen && selectedMemberId === m.id ? `${m.memberColor ?? "#1f7a3f"}22` : "#fff",
                        color: m.memberColor ?? "#1f7a3f",
                        fontWeight: 600,
                        cursor: canEdit ? "grab" : "pointer",
                      }
                    }
                    draggable={canEdit}
                    onDragStart={(e) => {
                      setDragMemberId(m.id);
                      setDragExtraPersonId(null);
                      e.dataTransfer.setData("application/x-member-id", m.id);
                      e.dataTransfer.effectAllowed = "copy";
                      setDragging(true);
                      setDragGhost(e, m.label);
                    }}
                    onDragEnd={() => {
                      setDragging(false);
                      setHoverCellKey(null);
                    }}
                    onClick={() => {
                      openMemberPopup(m.id);
                    }}
                  >
                    {m.label}
                  </button>
                  </div>
                ))}
                {extraPeopleForSidebar.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="btn btn-sm text-start w-100 py-2 px-3 d-flex align-items-center gap-2"
                    style={{
                      border: `1px solid ${p.color}`,
                      backgroundColor: editingExtraId === p.id ? `${p.color}22` : "#fff",
                      color: p.color,
                      fontWeight: 600,
                      cursor: canEdit ? "grab" : "default",
                    }}
                    draggable={canEdit}
                    onDragStart={(e) => {
                      setDragExtraPersonId(p.id);
                      setDragMemberId(null);
                      e.dataTransfer.setData("application/x-extra-person-id", p.id);
                      e.dataTransfer.effectAllowed = "copy";
                      setDragging(true);
                      setDragGhost(e, p.label);
                    }}
                    onDragEnd={() => {
                      setDragging(false);
                      setHoverCellKey(null);
                    }}
                    onClick={() => openExtraEditPopup(p.id)}
                  >
                    <span className="badge rounded-pill text-bg-secondary flex-shrink-0" style={{ fontSize: 9 }}>
                      Extra
                    </span>
                    <span className="text-truncate">{p.label}</span>
                  </button>
                ))}
              </div>
            </div>
            </section>
          </div>
        </div>
        <div className="col-12 col-md-8 col-xl-10 min-w-0">
      {configRoleFilter ? (
        <p className="small text-secondary mb-3 mt-2">
          Filtro ruolo attivo: conteggi, avvisi e vincoli usano <strong>tutte</strong> le assegnazioni; nella griglia vedi solo il ruolo selezionato.
        </p>
      ) : null}
      <div className="config-grid-zoom-shell w-100 overflow-x-auto pt-1 mt-1" style={{ zoom: configGridZoom }}>
      {configGridView === "standard" ? (
      <div className="table-responsive">
        <table className="table table-sm table-bordered align-middle mb-0" style={{ minWidth: 620, tableLayout: "fixed" }}>
          <thead className="position-sticky top-0 bg-white" style={{ zIndex: 2 }}>
            <tr>
              <th scope="col" className="text-nowrap" style={{ width: 92 }}>
                Giorno
              </th>
              {shiftTypes.map((st) => (
                <th key={st.id} scope="col" className="text-center small" style={{ minWidth: 110 }}>
                  <div className="fw-semibold">{st.name}</div>
                  <div className="text-secondary text-nowrap">
                    {st.startTime} - {st.endTime}
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {days.map((d) => {
              const dateStr = d.dateStr;
              const inactiveDay = !shiftTypes.some((st) => shiftActive(dateStr, st));
              const rowGap =
                (showGridControls && understaffedDates.has(dateStr)) ||
                (showGridControls && roleCompositionDates.has(dateStr)) ||
                (showGridControls &&
                  shiftTypes.some(
                    (st) => staleAssignmentCellKeys.has(`${dateStr}|${st.id}`) && (byCellDisplay.get(`${dateStr}|${st.id}`) ?? []).length > 0,
                  ));
              return (
                <tr key={dateStr} className={inactiveDay ? "table-light" : undefined} style={{ height: 60 }}>
                  <th
                    scope="row"
                    className="text-nowrap small p-0 align-middle ps-1"
                    style={rowGap ? { boxShadow: "inset 4px 0 0 #dc3545" } : undefined}
                    title={
                      rowGap
                        ? "Questo giorno ha almeno uno slot sotto il minimo organico o con composizione errata"
                        : undefined
                    }
                  >
                    <span className="fw-semibold">{d.day}</span>{" "}
                    <span className="text-secondary text-capitalize">{d.weekday}</span>
                  </th>
                  {shiftTypes.map((st) => {
                    const cell = byCellDisplay.get(`${dateStr}|${st.id}`) ?? [];
                    const shiftInactive = !shiftActive(dateStr, st);
                    const shiftBg = shiftInactive ? "#f8f9fa" : `${st.color}1A`;
                    const staleAssignments = shiftInactive && cell.length > 0;
                    const underStaff =
                      showGridControls &&
                      !shiftInactive &&
                      understaffedCells.keys.has(`${dateStr}|${st.id}`);
                    const roleCompositionBad =
                      showGridControls &&
                      !shiftInactive &&
                      roleCompositionIssues.keys.has(`${dateStr}|${st.id}`);
                    const under =
                      underStaff || roleCompositionBad || (showGridControls && staleAssignments);
                    return (
                      <td
                        key={`${dateStr}-${st.id}`}
                        className="align-middle p-0"
                        style={{
                          background: shiftBg,
                          height: 60,
                          minHeight: 60,
                          maxHeight: 60,
                          verticalAlign: "middle",
                          outline: hoverCellKey === `${dateStr}|${st.id}` ? "2px dashed #1f7a3f" : undefined,
                          outlineOffset: -2,
                          boxShadow: under ? "inset 0 0 0 2px #dc3545" : undefined,
                          cursor: canEdit && !shiftInactive ? "copy" : "default",
                        }}
                        title={cellIssueTitle(
                          dateStr,
                          st.id,
                          canEdit && !shiftInactive
                            ? "Clic per aggiungere; trascina da elenco persone"
                            : undefined,
                        )}
                        onClick={(e) => {
                          if (!canEdit || shiftInactive) return;
                          const el = e.target as HTMLElement;
                          if (el.closest("button")) return;
                          if (el.closest("[draggable='true']")) return;
                          setEditingExtraId(null);
                          setCellAddOpen({ date: dateStr, shiftTypeId: st.id });
                          setGuestNameDraft("");
                          setGuestColorDraft("#6b7280");
                          setExtraRoleDraft("");
                        }}
                        onDragOver={(e) => {
                          if (canEdit && !shiftInactive) {
                            e.preventDefault();
                            setHoverCellKey(`${dateStr}|${st.id}`);
                            const types = Array.from(e.dataTransfer.types ?? []);
                            e.dataTransfer.dropEffect = types.includes("application/x-assignment-id") ? "move" : "copy";
                          }
                        }}
                        onDragLeave={() => {
                          setHoverCellKey((prev) => (prev === `${dateStr}|${st.id}` ? null : prev));
                        }}
                        onDrop={(e) => {
                          if (!canEdit || shiftInactive) return;
                          e.preventDefault();
                          setHoverCellKey(null);
                          const assignmentId = e.dataTransfer.getData("application/x-assignment-id");
                          if (assignmentId) {
                            void moveAssignment(assignmentId, dateStr, st.id);
                            return;
                          }
                          const droppedMemberId = e.dataTransfer.getData("application/x-member-id") || dragMemberId;
                          if (droppedMemberId) {
                            void addAssignment(dateStr, st.id, droppedMemberId);
                            return;
                          }
                          const droppedExtraId =
                            e.dataTransfer.getData("application/x-extra-person-id") || dragExtraPersonId;
                          if (droppedExtraId) void assignExtraPerson(dateStr, st.id, droppedExtraId);
                        }}
                      >
                        <div className="d-flex flex-wrap gap-1 align-items-center px-1" style={{ minHeight: 60 }}>
                          {cell.map((a) => renderAssignmentChip(a))}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      ) : (
      <div className="config-calendar-weeks">
        <div
          className="calendar-dow-header d-grid gap-1 small text-secondary fw-semibold text-center mb-1"
          style={{ gridTemplateColumns: "repeat(7, minmax(0, 1fr))" }}
        >
          {["Lun", "Mar", "Mer", "Gio", "Ven", "Sab", "Dom"].map((h) => (
            <div key={`cfg-h-${h}`} className="py-1 min-w-0 text-truncate">
              {h}
            </div>
          ))}
        </div>
        {previewCalendarWeekRows.map((week, wi) => (
          <div
            key={`cfg-week-${wi}`}
            className="calendar-week-row d-grid gap-2 mb-2"
            style={{ gridTemplateColumns: "repeat(7, minmax(0, 1fr))" }}
          >
            {week.map((d, di) => {
              if (!d) {
                return (
                  <div
                    key={`cfg-empty-${wi}-${di}`}
                    className="calendar-day-cell calendar-day-cell--empty rounded-3 bg-light border border-light"
                    aria-hidden="true"
                  />
                );
              }
              const dateStr = d.dateStr;
              const inactiveDay = !shiftTypes.some((st) => shiftActive(dateStr, st));
              const rowGap =
                (showGridControls && understaffedDates.has(dateStr)) ||
                (showGridControls && roleCompositionDates.has(dateStr)) ||
                (showGridControls &&
                  shiftTypes.some(
                    (st) => staleAssignmentCellKeys.has(`${dateStr}|${st.id}`) && (byCellDisplay.get(`${dateStr}|${st.id}`) ?? []).length > 0,
                  ));
              return (
                <div key={`cfg-${dateStr}`} className="calendar-day-cell min-w-0">
                  <div
                    className={`rounded-3 p-2 h-100 d-flex flex-column border ${inactiveDay ? "bg-light" : "bg-white"}`}
                    style={{
                      minHeight: 200,
                      boxShadow: rowGap ? "inset 4px 0 0 #dc3545" : undefined,
                    }}
                    title={
                      rowGap
                        ? "Questo giorno ha almeno uno slot sotto il minimo organico o con composizione errata"
                        : undefined
                    }
                  >
                    <p className="fw-semibold small mb-1 text-truncate min-w-0" title={`${d.weekday} ${d.day}`}>
                      <span className="text-capitalize">{d.weekday}</span> {d.day}
                    </p>
                    <div className="d-grid gap-1 flex-grow-1 align-content-start">
                      {shiftTypes
                        .filter(
                          (st) =>
                            shiftActive(dateStr, st) ||
                            staleAssignmentCellKeys.has(`${dateStr}|${st.id}`),
                        )
                        .map((st) => {
                        const cell = byCellDisplay.get(`${dateStr}|${st.id}`) ?? [];
                        const shiftInactive = !shiftActive(dateStr, st);
                        const shiftBg = shiftInactive ? "#f8f9fa" : `${st.color}1A`;
                        const staleAssignments = shiftInactive && cell.length > 0;
                        const underStaff =
                          showGridControls &&
                          !shiftInactive &&
                          understaffedCells.keys.has(`${dateStr}|${st.id}`);
                        const roleCompositionBad =
                          showGridControls &&
                          !shiftInactive &&
                          roleCompositionIssues.keys.has(`${dateStr}|${st.id}`);
                        const under =
                          underStaff || roleCompositionBad || (showGridControls && staleAssignments);
                        return (
                          <div
                            key={`cfg-${dateStr}-${st.id}`}
                            className="rounded-2 p-2 d-flex flex-column calendar-shift-slot"
                            style={{
                              background: shiftBg,
                              minHeight: 56,
                              cursor: canEdit && !shiftInactive ? "copy" : "default",
                              outline: hoverCellKey === `${dateStr}|${st.id}` ? "2px dashed #1f7a3f" : undefined,
                              outlineOffset: 0,
                              boxShadow: under ? "inset 0 0 0 2px #dc3545" : undefined,
                            }}
                            title={cellIssueTitle(
                              dateStr,
                              st.id,
                              canEdit && !shiftInactive
                                ? "Clic per aggiungere; trascina da elenco persone"
                                : undefined,
                            )}
                            onClick={(e) => {
                              if (!canEdit || shiftInactive) return;
                              const el = e.target as HTMLElement;
                              if (el.closest("button")) return;
                              if (el.closest("[draggable='true']")) return;
                              setEditingExtraId(null);
                              setCellAddOpen({ date: dateStr, shiftTypeId: st.id });
                              setGuestNameDraft("");
                              setGuestColorDraft("#6b7280");
                              setExtraRoleDraft("");
                            }}
                            onDragOver={(e) => {
                              if (!canEdit || shiftInactive) return;
                              e.preventDefault();
                              setHoverCellKey(`${dateStr}|${st.id}`);
                              const types = Array.from(e.dataTransfer.types ?? []);
                              e.dataTransfer.dropEffect = types.includes("application/x-assignment-id") ? "move" : "copy";
                            }}
                            onDragLeave={() => {
                              setHoverCellKey((prev) => (prev === `${dateStr}|${st.id}` ? null : prev));
                            }}
                            onDrop={(e) => {
                              if (!canEdit || shiftInactive) return;
                              e.preventDefault();
                              setHoverCellKey(null);
                              const assignmentId = e.dataTransfer.getData("application/x-assignment-id");
                              if (assignmentId) {
                                void moveAssignment(assignmentId, dateStr, st.id);
                                return;
                              }
                              const droppedMemberId = e.dataTransfer.getData("application/x-member-id") || dragMemberId;
                              if (droppedMemberId) {
                                void addAssignment(dateStr, st.id, droppedMemberId);
                                return;
                              }
                              const droppedExtraId =
                                e.dataTransfer.getData("application/x-extra-person-id") || dragExtraPersonId;
                              if (droppedExtraId) void assignExtraPerson(dateStr, st.id, droppedExtraId);
                            }}
                          >
                            <div className="small fw-semibold config-cal-shift-title" style={{ fontSize: "0.7rem" }} title={`${st.name} ${st.startTime}-${st.endTime}`}>
                              {st.name}{" "}
                              <span className="text-secondary fw-normal">
                                {st.startTime}-{st.endTime}
                              </span>
                            </div>
                            <div className="d-flex flex-wrap gap-1 mt-1 align-items-center flex-grow-1 config-cal-chips">
                              {cell.map((a) => renderAssignmentChip(a, true))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      )}
      </div>
        </div>
      </div>

      </>
      )}
      </section>

      <section id="report" className="card mt-3">
        <div className="card-body">
          <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
            <h3 className="mb-0">Report</h3>
            {reportOpen ? (
              <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setReportOpen(false)}>
                Nascondi
              </button>
            ) : (
              <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setReportOpen(true)}>
                Visualizza report
                {unifiedGridIssues.problemCount > 0 ? (
                  <span className="badge text-bg-danger ms-2">{unifiedGridIssues.problemCount}</span>
                ) : null}
              </button>
            )}
          </div>
          {reportOpen ? (
            <div className="accordion" id="schedule-report-accordion">
              <div className="accordion-item">
                <h2 className="accordion-header">
                  <button
                    type="button"
                    className={`accordion-button ${reportAccordions.persone ? "" : "collapsed"}`}
                    onClick={() => setReportAccordions((p) => ({ ...p, persone: !p.persone }))}
                    aria-expanded={reportAccordions.persone}
                  >
                    Persone
                    <span className="badge text-bg-secondary ms-2">{riepilogoAllPeople.length}</span>
                  </button>
                </h2>
                <div className={`accordion-collapse collapse ${reportAccordions.persone ? "show" : ""}`}>
                  <div className="accordion-body p-0">
                    <div className="table-responsive">
                      <table className="table table-hover align-middle mb-0">
                        <thead className="table-light">
                          <tr>
                            <th scope="col" className="ps-4 py-3 border-0 text-secondary text-uppercase small fw-semibold">
                              Persona
                            </th>
                            <th scope="col" className="text-end py-3 border-0 text-secondary text-uppercase small fw-semibold">
                              Turni
                            </th>
                            <th scope="col" className="text-end py-3 border-0 text-secondary text-uppercase small fw-semibold">
                              Notti
                            </th>
                            <th scope="col" className="text-end py-3 border-0 text-secondary text-uppercase small fw-semibold">
                              Sabati
                            </th>
                            <th scope="col" className="text-end py-3 border-0 text-secondary text-uppercase small fw-semibold">
                              Festivi
                            </th>
                            <th scope="col" className="text-end py-3 border-0 text-secondary text-uppercase small fw-semibold">
                              Ore
                            </th>
                            <th scope="col" className="text-end pe-4 py-3 border-0 text-secondary text-uppercase small fw-semibold">
                              Gg liberi
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {riepilogoAllPeople.map((r) => {
                            const rowBg = r.rowColor ? `${r.rowColor}14` : undefined;
                            return (
                              <tr key={r.id} style={{ backgroundColor: rowBg }}>
                                <td className="ps-4 py-3">
                                  <div className="d-flex align-items-center gap-2 flex-wrap">
                                    {r.isExtra ? (
                                      <span className="badge rounded-pill text-bg-secondary flex-shrink-0" style={{ fontSize: 10 }}>
                                        Extra
                                      </span>
                                    ) : null}
                                    <span className="fw-semibold" style={r.rowColor ? { color: r.rowColor } : undefined}>
                                      {r.label}
                                    </span>
                                  </div>
                                  {r.professionalRole ? (
                                    <div className="small text-secondary mt-1">{r.professionalRole}</div>
                                  ) : null}
                                </td>
                                <td className="text-end">{r.shiftCount}</td>
                                <td className="text-end text-secondary">{r.nightCount > 0 ? r.nightCount : "—"}</td>
                                <td className="text-end text-secondary">{r.satCount > 0 ? r.satCount : "—"}</td>
                                <td className="text-end text-secondary">{r.festiveCount > 0 ? r.festiveCount : "—"}</td>
                                <td className="text-end fw-semibold">{r.hoursTotal}</td>
                                <td className="text-end pe-4">{r.freeDays}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    {solverContractAlerts.length > 0 ? (
                      <div className="px-3 pb-3">
                        <ScheduleSolverRelaxationsReport alerts={solverContractAlerts} />
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>

              <div className="accordion-item">
                <h2 className="accordion-header">
                  <button
                    type="button"
                    className={`accordion-button ${reportAccordions.errori ? "" : "collapsed"} ${
                      unifiedGridIssues.problemCount > 0 ? "text-danger" : ""
                    }`}
                    onClick={() => setReportAccordions((p) => ({ ...p, errori: !p.errori }))}
                    aria-expanded={reportAccordions.errori}
                  >
                    Errori
                    {unifiedGridIssues.problemCount > 0 ? (
                      <span className="badge text-bg-danger ms-2">{unifiedGridIssues.problemCount}</span>
                    ) : (
                      <span className="badge text-bg-secondary ms-2">0</span>
                    )}
                  </button>
                </h2>
                <div className={`accordion-collapse collapse ${reportAccordions.errori ? "show" : ""}`}>
                  <div className="accordion-body">
                    {!showGridControls ? (
                      <p className="text-secondary small mb-0">
                        Genera i turni (con almeno un&apos;assegnazione) per vedere gli errori di copertura.
                      </p>
                    ) : unifiedGridIssues.days.length === 0 ? (
                      <p className="text-secondary small mb-0">Nessun errore.</p>
                    ) : (
                      <div className="small" style={{ maxHeight: 420, overflowY: "auto" }}>
                        {unifiedGridIssues.days.map((day) => (
                          <p key={day.dateStr} className="mb-2">
                            {day.shifts.map((sh, i) => (
                              <Fragment key={sh.cellKey}>
                                {i > 0 ? " | " : null}
                                <strong>
                                  {i === 0 ? `${day.dateLabel} ${sh.shiftName}` : sh.shiftName}
                                </strong>{" "}
                                {sh.problems.join(" | ")}
                              </Fragment>
                            ))}
                          </p>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="accordion-item" id="festivi">
                <h2 className="accordion-header">
                  <button
                    type="button"
                    className={`accordion-button ${reportAccordions.festivi ? "" : "collapsed"}`}
                    onClick={() => setReportAccordions((p) => ({ ...p, festivi: !p.festivi }))}
                    aria-expanded={reportAccordions.festivi}
                  >
                    Festivi e eccezioni
                    <span className="badge text-bg-secondary ms-2">{holidayList.length}</span>
                  </button>
                </h2>
                <div className={`accordion-collapse collapse ${reportAccordions.festivi ? "show" : ""}`}>
                  <div className="accordion-body">
                    <p className="small text-secondary mb-3">Override relativi a questo turno (non al calendario).</p>
                    <ScheduleHolidayOverridesPanel
                      scheduleId={scheduleId}
                      canEdit={canEditRules}
                      initialScheduleRules={scheduleRules}
                      shiftTypes={shiftTypes.map((st) => ({
                        id: st.id,
                        name: st.name,
                        activeWeekdays: st.activeWeekdays,
                      }))}
                    />
                  </div>
                </div>
              </div>

              <div className="accordion-item" id="regole">
                <h2 className="accordion-header">
                  <button
                    type="button"
                    className={`accordion-button ${reportAccordions.regole ? "" : "collapsed"}`}
                    onClick={() => setReportAccordions((p) => ({ ...p, regole: !p.regole }))}
                    aria-expanded={reportAccordions.regole}
                  >
                    Regole
                    <span className="badge text-bg-secondary ms-2">
                      {rulesDraft.length + solverRuleAlerts.length}
                    </span>
                  </button>
                </h2>
                <div className={`accordion-collapse collapse ${reportAccordions.regole ? "show" : ""}`}>
                  <div className="accordion-body">
                    <p className="small text-secondary mb-2">Regole di co-presenza o esclusione tra persone.</p>
                    {!canEditRules ? (
                      <p className="small text-warning mb-2">Modifica consentita solo quando il turno è in bozza.</p>
                    ) : null}

                    {rulesDraft.length === 0 ? (
                      <>
                        <div className="border rounded-3 p-3">
                          <p className="small text-secondary mb-0">Non ci sono regole.</p>
                        </div>
                        <div className="mt-3">
                          <button
                            type="button"
                            className="btn btn-sm btn-success"
                            onClick={() => openRuleModal(null)}
                            disabled={!canEditRules || loadingKey !== null}
                          >
                            Aggiungi regola
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="d-grid gap-2">
                        {rulesDraft.map((r) => (
                          <div
                            key={r.id}
                            className="border rounded-3 p-3 d-flex justify-content-between align-items-start gap-3 flex-wrap"
                          >
                            <div style={{ minWidth: 260, flex: 1 }}>
                              <div className="fw-semibold">{r.name}</div>
                              <div className="small text-secondary">
                                {r.kind === "ALWAYS_WITH" ? "Deve stare con" : "Non deve stare con"} ·{" "}
                                {r.dates && r.dates.length
                                  ? `${r.dates.length} giorni selezionati`
                                  : "Sempre (tutto il periodo)"}
                              </div>
                            </div>
                            <div className="d-flex gap-2">
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-secondary"
                                onClick={() => openRuleModal(r.id)}
                                disabled={loadingKey !== null || !canEditRules}
                              >
                                Modifica
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-danger turny-btn-action"
                                onClick={() => setDeleteRuleTargetId(r.id)}
                                disabled={loadingKey !== null || !canEditRules}
                              >
                                Elimina
                              </button>
                            </div>
                          </div>
                        ))}
                        <div className="d-flex justify-content-end mt-1">
                          <button
                            type="button"
                            className="btn btn-sm btn-success"
                            onClick={() => openRuleModal(null)}
                            disabled={!canEditRules || loadingKey !== null}
                          >
                            Aggiungi regola
                          </button>
                        </div>
                      </div>
                    )}

                    {solverRuleAlerts.length > 0 ? (
                      <div className="mt-3">
                        <ScheduleSolverRelaxationsReport alerts={solverRuleAlerts} />
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {ruleModalOpen ? (
        <>
          <div className="modal fade show d-block" tabIndex={-1} role="dialog" aria-modal="true">
            <div className="modal-dialog modal-dialog-centered modal-xl">
              <div className="modal-content turny-modal">
                <div className="modal-header">
                  <h5 className="modal-title">{editingRuleId ? "Modifica regola" : "Nuova regola"}</h5>
                  <button type="button" className="btn-close" aria-label="Chiudi" onClick={() => setRuleModalOpen(false)} />
                </div>
                <div className="modal-body pb-4">
                  {ruleModalError ? <div className="alert alert-danger py-2 mb-3">{ruleModalError}</div> : null}
                  <div className="row g-3">
                    <div className="col-12 col-lg-6">
                      <label className="form-label small mb-1">Nome</label>
                      <input
                        className="form-control"
                        value={ruleName}
                        onChange={(e) => setRuleName(e.target.value)}
                        placeholder="Es. Tirocinante con tutor"
                      />
                    </div>

                    <div className="col-12 col-lg-6">
                      <label className="form-label small mb-1">Giorni (opzionale)</label>
                      <div>
                        <DateMultiPicker
                          selectedDates={ruleDates}
                          onChange={setRuleDates}
                          allowedDates={dates}
                          triggerLabel="Seleziona giorni"
                        />
                        {!ruleDates.length ? <span className="small text-secondary d-block mt-1">Lascia vuoto → vale per tutto il periodo</span> : null}
                      </div>
                    </div>

                    <div className="col-12 col-lg-5">
                      <label className="form-label small mb-1">Se (persona/ruolo)</label>
                      <input
                        ref={ifQueryInputRef}
                        className="form-control"
                        value={ifQuery}
                        onChange={(e) => setIfQuery(e.target.value)}
                        placeholder="Scrivi per cercare persone o ruoli…"
                      />
                      {ifQuery.trim() ? (
                        <div className="border rounded-3 mt-2 bg-white" style={{ maxHeight: 220, overflowY: "auto" }} onMouseDown={(e) => e.preventDefault()}>
                          {selectorOptions
                            .filter((o) => o.label.toLowerCase().includes(ifQuery.trim().toLowerCase()))
                            .slice(0, 30)
                            .map((o) => (
                              <button
                                key={`ifopt-${o.key}`}
                                type="button"
                                className="w-100 text-start bg-white border-0 py-2 px-2"
                                onClick={() => {
                                  setRuleIfSelectors((prev) => (prev.includes(o.key) ? prev : [...prev, o.key]));
                                  setIfQuery("");
                                }}
                                style={{ borderBottom: "1px solid #eef2f3" }}
                              >
                                {o.label}
                              </button>
                            ))}
                        </div>
                      ) : null}
                      {ruleIfSelectors.length ? (
                        <div className="d-flex flex-wrap gap-1 mt-2">
                          {ruleIfSelectors.map((s) => (
                            <span
                              key={`ifsel-${s}`}
                              className="badge border d-inline-flex align-items-center gap-1"
                              style={
                                s.startsWith("ROLE:")
                                  ? { backgroundColor: "#f3f4f6", color: "#374151" }
                                  : { backgroundColor: `${selectorColor(s) ?? "#1f7a3f"}1f`, color: selectorColor(s) ?? "#1f7a3f" }
                              }
                            >
                              {selectorLabel(s)}{" "}
                              <button type="button" className="border-0 bg-transparent" onClick={() => setRuleIfSelectors((p) => p.filter((x) => x !== s))}>
                                ✕
                              </button>
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>

                    <div className="col-12 col-lg-2">
                      <label className="form-label small mb-1">Relazione</label>
                      <select
                        className="form-select"
                        value={ruleKind}
                        onChange={(e) => setRuleKind(e.target.value === "NEVER_WITH" ? "NEVER_WITH" : "ALWAYS_WITH")}
                      >
                        <option value="ALWAYS_WITH">Deve stare con</option>
                        <option value="NEVER_WITH">Non deve stare con</option>
                      </select>
                    </div>

                    <div className="col-12 col-lg-5">
                      <label className="form-label small mb-1">Con (persona/ruolo)</label>
                      <input
                        ref={thenQueryInputRef}
                        className="form-control"
                        value={thenQuery}
                        onChange={(e) => setThenQuery(e.target.value)}
                        placeholder="Scrivi per cercare persone o ruoli…"
                      />
                      {thenQuery.trim() ? (
                        <div className="border rounded-3 mt-2 bg-white" style={{ maxHeight: 220, overflowY: "auto" }} onMouseDown={(e) => e.preventDefault()}>
                          {selectorOptions
                            .filter((o) => o.label.toLowerCase().includes(thenQuery.trim().toLowerCase()))
                            .slice(0, 30)
                            .map((o) => (
                              <button
                                key={`thenopt-${o.key}`}
                                type="button"
                                className="w-100 text-start bg-white border-0 py-2 px-2"
                                onClick={() => {
                                  setRuleThenSelectors((prev) => (prev.includes(o.key) ? prev : [...prev, o.key]));
                                  setThenQuery("");
                                }}
                                style={{ borderBottom: "1px solid #eef2f3" }}
                              >
                                {o.label}
                              </button>
                            ))}
                        </div>
                      ) : null}
                      {ruleThenSelectors.length ? (
                        <div className="d-flex flex-wrap gap-1 mt-2">
                          {ruleThenSelectors.map((s) => (
                            <span
                              key={`thensel-${s}`}
                              className="badge border d-inline-flex align-items-center gap-1"
                              style={
                                s.startsWith("ROLE:")
                                  ? { backgroundColor: "#f3f4f6", color: "#374151" }
                                  : { backgroundColor: `${selectorColor(s) ?? "#1f7a3f"}1f`, color: selectorColor(s) ?? "#1f7a3f" }
                              }
                            >
                              {selectorLabel(s)}{" "}
                              <button type="button" className="border-0 bg-transparent" onClick={() => setRuleThenSelectors((p) => p.filter((x) => x !== s))}>
                                ✕
                              </button>
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </div>
                <div className="modal-footer turny-modal-footer-split">
                  <button type="button" className="btn btn-outline-secondary" onClick={() => setRuleModalOpen(false)} disabled={loadingKey !== null}>
                    Annulla
                  </button>
                  <button
                    type="button"
                    className="btn btn-success"
                    disabled={loadingKey !== null || !canEditRules || ruleName.trim().length < 2 || ruleIfSelectors.length === 0 || ruleThenSelectors.length === 0}
                    onClick={() => {
                      const id = editingRuleId ?? crypto.randomUUID();
                      const next: RuleDraft = {
                        id,
                        name: ruleName.trim(),
                        kind: ruleKind,
                        ifSelectors: ruleIfSelectors,
                        thenSelectors: ruleThenSelectors,
                        dates: ruleDates.length ? ruleDates : undefined,
                      };
                      const nextRules = editingRuleId ? rulesDraft.map((r) => (r.id === id ? next : r)) : [...rulesDraft, next];
                      void (async () => {
                        const ok = await saveAllRules(nextRules, true);
                        if (ok) setRuleModalOpen(false);
                      })();
                    }}
                  >
                    Salva
                  </button>
                </div>
              </div>
            </div>
          </div>
          <div role="presentation" onClick={() => setRuleModalOpen(false)} style={{ position: "fixed", inset: 0, backgroundColor: "rgba(0,0,0,0.06)", zIndex: 1040 }} />
        </>
      ) : null}

      {(canEdit || (canManageSchedule && scheduleStatus === "DRAFT")) ? (
        <section className="card mt-3 border-secondary border-opacity-25">
          <div className="card-body py-3 d-flex flex-wrap justify-content-end gap-2 align-items-center">
            {canEdit ? (
              <>
                <button
                  type="button"
                  className="btn btn-outline-secondary"
                  onClick={() => void exportConfigBundle()}
                  disabled={loadingKey !== null}
                  title="Scarica JSON con assegnazioni, vincoli di periodo, regole turno e regole calendario"
                >
                  {loadingKey === "export" ? "Esporto JSON…" : "Esporta JSON"}
                </button>
                <input
                  ref={importFileRef}
                  type="file"
                  accept="application/json,.json"
                  className="d-none"
                  onChange={onImportFilePicked}
                />
                <button
                  type="button"
                  className="btn btn-outline-secondary"
                  onClick={openImportPicker}
                  disabled={loadingKey !== null || importLoading}
                >
                  Importa JSON
                </button>
                <button type="button" className="btn btn-danger turny-btn-action" onClick={() => setClearOpen(true)} disabled={loadingKey !== null}>
                  Svuota griglia
                </button>
                <button type="button" className="btn btn-success px-4" onClick={() => void publishSchedule()} disabled={loadingKey !== null || !canManageSchedule}>
                  {loadingKey === "publish" ? "Pubblicazione..." : "Pubblica"}
                </button>
              </>
            ) : null}
          </div>
        </section>
      ) : null}

      {importModalOpen ? (
        <>
          <div className="modal fade show d-block" tabIndex={-1} role="dialog" aria-modal="true" style={{ zIndex: 1055 }}>
            <div className="modal-dialog modal-dialog-centered">
              <div className="modal-content">
                <div className="modal-header py-2">
                  <h2 className="modal-title h6 mb-0">Importa configurazione turno</h2>
                  <button
                    type="button"
                    className="btn-close"
                    aria-label="Chiudi"
                    onClick={() => {
                      if (importLoading) return;
                      setImportModalOpen(false);
                      setImportBundle(null);
                    }}
                  />
                </div>
                <div className="modal-body">
                  <p className="small mb-2">
                    <strong>Attenzione:</strong> confermando, tutte le assegnazioni e i vincoli di periodo già presenti in{" "}
                    <strong>questo</strong> turno vengono <strong>eliminati e sostituiti</strong> dal file. Se il turno è già
                    compilato, non c’è unione: è una sovrascrittura completa.
                  </p>
                  <p className="small text-secondary mb-3">
                    Importabile solo sullo <strong>stesso calendario</strong> da cui è stato esportato il file (stessi membri e
                    fasce). Le regole turno nel file sostituiscono quelle attuali del turno.
                  </p>
                  <div className="form-check mb-0">
                    <input
                      id="import-cal-rules"
                      className="form-check-input"
                      type="checkbox"
                      checked={importReplaceCalendarRules}
                      onChange={(e) => setImportReplaceCalendarRules(e.target.checked)}
                      disabled={importLoading}
                    />
                    <label className="form-check-label small" htmlFor="import-cal-rules">
                      Sostituisci anche le <strong>regole calendario</strong> (es. festivi) con quelle nel file — riguarda{" "}
                      <strong>tutti i turni</strong> di questo calendario, non solo questo periodo.
                    </label>
                  </div>
                </div>
                <div className="modal-footer turny-modal-footer-split">
                  <button
                    type="button"
                    className="btn btn-outline-secondary"
                    disabled={importLoading}
                    onClick={() => {
                      setImportModalOpen(false);
                      setImportBundle(null);
                    }}
                  >
                    Annulla
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger turny-btn-action"
                    disabled={importLoading || !importBundle}
                    onClick={() => void confirmConfigImport()}
                  >
                    {importLoading ? "Import…" : "Importa e sovrascrivi"}
                  </button>
                </div>
              </div>
            </div>
          </div>
          <div
            role="presentation"
            className="modal-backdrop fade show"
            style={{ zIndex: 1050 }}
            onClick={() => {
              if (importLoading) return;
              setImportModalOpen(false);
              setImportBundle(null);
            }}
          />
        </>
      ) : null}

      {cellAddOpen || editingExtraId ? (
        <>
          <div className="modal fade show d-block" tabIndex={-1} role="dialog" aria-modal="true" style={{ zIndex: 1055 }}>
            <div className="modal-dialog modal-dialog-centered modal-lg">
              <div className="modal-content turny-modal">
                <div className="modal-header px-4 pt-3 pb-3">
                  <h2 className="modal-title h5 mb-0">
                    {editingExtraId ? "Modifica persona extra" : "Aggiungi persona extra"}
                  </h2>
                  <button
                    type="button"
                    className="btn-close"
                    aria-label="Chiudi"
                    onClick={() => void closeExtraPopup()}
                  />
                </div>
                <div className="modal-body px-4 pb-4 pt-0">
                  {cellAddOpen ? (
                    <div className="rounded-3 border bg-light px-3 py-2 mb-4 text-secondary">
                      <span className="fw-semibold text-body">{formatDateIt(cellAddOpen.date)}</span>
                      <span className="mx-2">·</span>
                      <span className="fw-semibold text-body">
                        {shiftTypes.find((s) => s.id === cellAddOpen.shiftTypeId)?.name ?? "—"}
                      </span>
                    </div>
                  ) : null}
                  <div className="d-grid gap-4">
                    <div className="w-100">
                      <label className="form-label fw-semibold mb-2" htmlFor="extra-guest-name">
                        Nome
                      </label>
                      <input
                        id="extra-guest-name"
                        type="text"
                        className="form-control w-100"
                        placeholder="Nome o sigla"
                        maxLength={120}
                        value={guestNameDraft}
                        onChange={(e) => setGuestNameDraft(e.target.value)}
                        disabled={loadingKey !== null}
                        autoFocus
                      />
                    </div>
                    <div className="w-100">
                      <span className="form-label fw-semibold mb-2 d-block">Colore</span>
                      <ColorPalettePicker
                        value={guestColorDraft.match(/^#[0-9A-Fa-f]{6}$/) ? guestColorDraft : "#6b7280"}
                        onChange={(hex) => setGuestColorDraft(hex)}
                        disabled={loadingKey !== null}
                      />
                    </div>
                    <div className="w-100">
                      <span className="form-label fw-semibold mb-2 d-block">Ruoli</span>
                      <ProfessionalRoleInput
                        value={extraRoleDraft}
                        onChange={setExtraRoleDraft}
                        suggestions={professionalRoleSuggestions}
                        orgSlug={orgSlug}
                        canManageGlobalRoles={canManageSchedule}
                        disabled={loadingKey !== null}
                        name="schedule-extra-professional-role"
                        className="form-control w-100"
                      />
                    </div>
                  </div>
                </div>
                <div className="modal-footer turny-modal-footer-split px-4 pb-3 pt-0">
                  <button
                    type="button"
                    className="btn btn-outline-secondary turny-btn-action"
                    onClick={() => void closeExtraPopup()}
                    disabled={loadingKey !== null}
                  >
                    Annulla
                  </button>
                  <button
                    type="button"
                    className="btn btn-success turny-btn-action"
                    onClick={() => void saveExtraPopup()}
                    disabled={loadingKey !== null || !guestNameDraft.trim() || !extraRolesValid(extraRoleDraft)}
                  >
                    {editingExtraId ? "Salva" : "Aggiungi"}
                  </button>
                </div>
              </div>
            </div>
          </div>
          <div
            role="presentation"
            className="modal-backdrop fade show"
            style={{ zIndex: 1050 }}
            onClick={() => void closeExtraPopup()}
          />
        </>
      ) : null}

      <InfeasibleGenerateModal
        open={infeasibleModal.open}
        onClose={() => setInfeasibleModal((s) => ({ ...s, open: false }))}
        message={infeasibleModal.message}
        hints={infeasibleModal.hints}
        solverAlerts={infeasibleModal.solverAlerts}
        orgSlug={orgSlug}
        calId={calId}
      />

      <ConfirmModal
        open={memberDiscardConfirmOpen}
        nested
        title="Modifiche non salvate"
        message="Hai modificato indisponibilità o colore senza salvare. Uscire dalla scheda persona e annullare le modifiche?"
        confirmLabel="Abbandona"
        cancelLabel="Continua a modificare"
        confirmVariant="danger"
        loading={false}
        onCancel={() => setMemberDiscardConfirmOpen(false)}
        onConfirm={() => closeMemberPopup(true)}
      />
      <ConfirmModal
        open={memberResetConfirmOpen}
        nested
        title="Reset indisponibilità"
        message="Le indisponibilità che hai impostato in questa scheda verranno eliminate e ripristinate quelle generiche"
        confirmLabel="Ripristina generici"
        cancelLabel="Annulla"
        confirmVariant="danger"
        loading={false}
        onCancel={() => setMemberResetConfirmOpen(false)}
        onConfirm={applyAvailabilityFromGenericOnly}
      />
      <ConfirmModal
        open={deleteId !== null}
        title="Rimuovi assegnazione"
        message="Rimuovere questa persona dal turno?"
        confirmLabel="Rimuovi"
        cancelLabel="Annulla"
        confirmVariant="danger"
        loading={loadingKey?.endsWith("|del") ?? false}
        onCancel={() => setDeleteId(null)}
        onConfirm={() => (deleteId ? void removeAssignment(deleteId) : undefined)}
      />
      <ConfirmModal
        open={regenerateConfirmOpen}
        title="Rigenera turni"
        message="Verranno eliminati tutti i turni creati dal motore e ne verrà calcolato un nuovo piano. Le assegnazioni inserite a mano restano fisse."
        confirmLabel="Rigenera"
        cancelLabel="Annulla"
        confirmVariant="success"
        loading={loadingKey === "generate"}
        onCancel={() => setRegenerateConfirmOpen(false)}
        onConfirm={() => {
          setRegenerateConfirmOpen(false);
          void generateAuto(true);
        }}
      />
      <ConfirmModal
        open={clearOpen}
        title="Svuota griglia"
        message="Confermi l'eliminazione di tutte le assegnazioni del periodo (automatiche e manuali)?"
        confirmLabel="Svuota"
        cancelLabel="Annulla"
        confirmVariant="danger"
        loading={loadingKey === "clear"}
        onCancel={() => setClearOpen(false)}
        onConfirm={() => void clearAllAssignments()}
      />
      <ConfirmModal
        open={deleteRuleTargetId !== null}
        title="Elimina regola"
        message="Sei sicuro di voler eliminare questa regola? L'operazione non è reversibile."
        confirmLabel="Elimina"
        confirmVariant="danger"
        loading={loadingKey === "rules"}
        onCancel={() => setDeleteRuleTargetId(null)}
        onConfirm={() => {
          if (!deleteRuleTargetId) return;
          const next = rulesDraft.filter((x) => x.id !== deleteRuleTargetId);
          void (async () => {
            await saveAllRules(next, false);
            setDeleteRuleTargetId(null);
          })();
        }}
      />
      {memberPopupOpen && selectedMemberId ? (
        <>
          <div className="modal fade show d-block" tabIndex={-1} role="dialog" aria-modal="true">
            <div className="modal-dialog modal-dialog-centered modal-lg">
              <div className="modal-content turny-modal">
                <div className="modal-header">
                  <div>
                    <h5 className="modal-title mb-0">
                      Scheda turni {memberById.get(selectedMemberId)?.label ?? ""}
                    </h5>
                    {memberById.get(selectedMemberId)?.professionalRole ? (
                      <small className="text-secondary">{memberById.get(selectedMemberId)!.professionalRole}</small>
                    ) : null}
                  </div>
                  <button type="button" className="btn-close" aria-label="Chiudi" onClick={() => closeMemberPopup(false)} />
                </div>
                <div className="modal-body pb-4">
                  {(() => {
                    const mem = memberById.get(selectedMemberId);
                    const cfgParts: { label: string; value: string }[] = [];
                    if (mem?.contractShiftsMonth != null) {
                      const eff = effectiveMaxShiftsMonthMember(mem, memberVacationDaysDraft);
                      if (eff != null) cfgParts.push({ label: "Max turni", value: String(eff) });
                    }
                    if (mem?.configMaxNights != null)
                      cfgParts.push({ label: "Max notti", value: String(mem.configMaxNights) });
                    if (mem?.configMaxSaturdays != null)
                      cfgParts.push({ label: "Max sabati", value: String(mem.configMaxSaturdays) });
                    if (mem?.configMaxSundays != null)
                      cfgParts.push({ label: "Max festivi", value: String(mem.configMaxSundays) });
                    if (cfgParts.length === 0) return null;
                    return (
                      <div className="d-flex flex-wrap gap-3 mb-2">
                        {cfgParts.map((p) => (
                          <span key={p.label} className="small text-secondary">
                            <strong>{p.label}:</strong> {p.value}
                          </span>
                        ))}
                      </div>
                    );
                  })()}
                  <div className="row g-3">
                    <div className="col-12 member-popup-options d-flex flex-column gap-3 pt-4">
                      <div className="member-popup-field-row">
                        <span className="member-popup-field-label">Colore</span>
                        <div className="member-popup-field-control">
                          <ColorPalettePicker
                            value={memberColorDraft}
                            onChange={(hex) => {
                              setMemberUseOrgColor(false);
                              setMemberColorDraft(hex);
                            }}
                            inheritOption
                            inheritSelected={memberUseOrgColor}
                            onSelectInherit={() => setMemberUseOrgColor(true)}
                            inheritDisplayColor={
                              selectedMemberId
                                ? memberById.get(selectedMemberId)?.orgDisplayColor ??
                                  memberById.get(selectedMemberId)?.memberColor ??
                                  "#3B8BD4"
                                : "#3B8BD4"
                            }
                            disabled={loadingKey !== null}
                          />
                        </div>
                      </div>
                      <div className="member-popup-field-row">
                        <label className="member-popup-field-label" htmlFor="member-vacation-days">
                          Giorni di ferie
                        </label>
                        <input
                          id="member-vacation-days"
                          type="number"
                          className="form-control form-control-sm member-popup-field-control"
                          style={{ width: "7rem" }}
                          min={0}
                          max={366}
                          step={1}
                          value={memberVacationDaysDraft}
                          onChange={(e) => {
                            const n = Number(e.target.value);
                            setMemberVacationDaysDraft(Number.isFinite(n) ? Math.max(0, Math.min(366, Math.floor(n))) : 0);
                          }}
                          disabled={loadingKey !== null}
                        />
                      </div>
                      <div className="member-popup-field-row">
                        <span className="member-popup-field-label">Extra disponibilità</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={memberExtraAvailabilityDraft}
                          aria-label="Extra disponibilità"
                          className={`turny-toggle-switch member-popup-field-control ${memberExtraAvailabilityDraft ? "is-on" : ""}`}
                          onClick={() => setMemberExtraAvailabilityDraft((v) => !v)}
                          disabled={loadingKey !== null}
                        >
                          <span className="turny-toggle-switch-track" aria-hidden="true">
                            <span className="turny-toggle-switch-knob" />
                          </span>
                        </button>
                      </div>
                    </div>
                    <div className="col-12">
                      <p className="small text-secondary mb-2 lh-sm">
                        Verde contorno = disponibile · Verde pieno = obbligatorio · Rosso pieno = indisponibile
                        <br />
                        Giorno verde pieno + fasce grigio chiaro = DEVE almeno una fascia a scelta · Fascia verde pieno = DEVE quella fascia
                        <br />
                        Bordo rosso = disponibile nonostante vincolo settimanale · Bordo rosso e fondo verde = obbligo nonostante vincolo settimanale
                        <br />
                        Grigio = turno non previsto quel giorno
                      </p>
                      <div className="d-grid gap-2">
                        {days.map((d) => {
                          const dayOff = memberDayOff[d.dateStr];
                          const dayMust = memberDayMust[d.dateStr];
                          const dayBase = memberBaseDayOff[d.dateStr];
                          const hasCalendarShifts = shiftTypes.some((st) => shiftActive(d.dateStr, st));
                          const { slots: daySlots, sundayLayout } = layoutSlotsForDate(
                            d.dateStr,
                            holidayList,
                            shiftTypes,
                            (ds, st) => shiftActive(ds, st as ShiftTypeCol),
                          );
                          let offSlots = 0;
                          let activeSlots = 0;
                          for (const slot of daySlots) {
                            const sts = popupShiftTypesForSlot(d.dateStr, slot);
                            if (!sts.length) continue;
                            activeSlots += 1;
                            const slotOff = sts.every((st) => {
                              const k = `${d.dateStr}|${st.id}`;
                              return memberShiftOff[k] && !memberShiftMust[k];
                            });
                            if (slotOff) offSlots += 1;
                          }
                          const allSlotsOff =
                            hasCalendarShifts && activeSlots > 0 && offSlots === activeSlots;
                          let dayTileClass = "btn-outline-success";
                          if (!hasCalendarShifts) dayTileClass = "schedule-member-shift-na";
                          else if (allSlotsOff || (dayOff && !dayMust)) dayTileClass = "btn-danger";
                          else if (!dayOff && dayMust && dayBase) dayTileClass = "schedule-member-must-generic-bypass-btn";
                          else if (!dayOff && dayMust) dayTileClass = "btn-success";
                          else if (!dayOff && !dayMust && dayBase) dayTileClass = "schedule-member-generic-bypass-btn";
                          return (
                            <div key={d.dateStr} className="d-flex align-items-stretch gap-2">
                              <button
                                type="button"
                                className={`btn btn-sm schedule-member-popup-tile ${dayTileClass}`}
                                onClick={() => toggleDay(d.dateStr)}
                                disabled={loadingKey !== null || !hasCalendarShifts}
                                style={{ width: 120, flexShrink: 0, justifyContent: "center" }}
                                title={
                                  dayBase
                                    ? dayOff
                                      ? "Indisponibile (come da vincolo generico o da periodo)"
                                      : dayMust
                                        ? "DEVE almeno una fascia a scelta"
                                        : "Disponibile: vincolo generico sul giorno superato per questo periodo"
                                    : dayMust
                                      ? "DEVE almeno una fascia a scelta"
                                      : undefined
                                }
                              >
                                {d.day} {d.weekday}
                              </button>
                              <div className="weekly-unavail-slots-grid">
                                {sundayLayout
                                  ? daySlots.map((slot) => {
                                      const wide = slot === "turnoUnico";
                                      const slotInactive = popupShiftTypesForSlot(d.dateStr, slot).length === 0;
                                      return (
                                        <button
                                          key={`${d.dateStr}|${slot}`}
                                          type="button"
                                          className={`btn btn-sm schedule-member-popup-tile ${wide ? "weekly-unavail-slot--wide " : ""}${slotTileClass(d.dateStr, slot)}`}
                                          onClick={() => toggleSlot(d.dateStr, slot)}
                                          disabled={loadingKey !== null || slotInactive}
                                        >
                                          {WEEKLY_SLOT_LABELS[slot]}
                                        </button>
                                      );
                                    })
                                  : daySlots.map((slot) => {
                                      const slotInactive = popupShiftTypesForSlot(d.dateStr, slot).length === 0;
                                      return (
                                        <button
                                          key={`${d.dateStr}|${slot}`}
                                          type="button"
                                          className={`btn btn-sm schedule-member-popup-tile ${slotTileClass(d.dateStr, slot)}`}
                                          onClick={() => toggleSlot(d.dateStr, slot)}
                                          disabled={loadingKey !== null || slotInactive}
                                        >
                                          {WEEKLY_SLOT_LABELS[slot]}
                                        </button>
                                      );
                                    })}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                    <div className="col-12 d-flex flex-wrap justify-content-end gap-2">
                      <button className="btn btn-outline-secondary" onClick={() => closeMemberPopup(false)} disabled={loadingKey !== null}>
                        Annulla
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger turny-btn-action"
                        onClick={() => setMemberResetConfirmOpen(true)}
                        disabled={loadingKey !== null}
                      >
                        Reset indisponibilità
                      </button>
                      <button className="btn btn-success" onClick={() => void saveMemberPopup()} disabled={loadingKey !== null}>
                        Salva
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div
            role="presentation"
            onClick={() => closeMemberPopup(false)}
            style={{ position: "fixed", inset: 0, backgroundColor: "rgba(0,0,0,0.06)", zIndex: 1040 }}
          />
        </>
      ) : null}
      {previewOpen ? (
        <>
          <div className="modal fade show d-block" tabIndex={-1} role="dialog" aria-modal="true">
            <div className="modal-dialog" style={{ maxWidth: "95vw", width: "95vw" }}>
              <div className="modal-content turny-modal" style={{ minHeight: "88vh" }}>
                <div className="modal-header">
                  <div className="d-flex flex-column">
                    <h5 className="modal-title mb-1">Calendario {calendarName ?? ""} {periodLabel ?? ""}</h5>
                    <div className="d-flex align-items-center gap-2 flex-wrap" aria-label="Viste visualizzazione">
                      <button
                        type="button"
                        className={`btn btn-sm ${viewMode === "standard" ? "btn-success" : "btn-outline-success"}`}
                        onClick={() => setViewMode("standard")}
                      >
                        <Image
                          src="/badge.svg"
                          alt=""
                          width={20}
                          height={20}
                          style={{ marginRight: 8, filter: viewMode === "standard" ? "brightness(0) invert(1)" : "none" }}
                        />
                        Standard
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${viewMode === "calendar" ? "btn-success" : "btn-outline-success"}`}
                        onClick={() => setViewMode("calendar")}
                      >
                        <Image
                          src="/icon-calendar.svg"
                          alt=""
                          width={20}
                          height={20}
                          style={{ marginRight: 8, filter: viewMode === "calendar" ? "brightness(0) invert(1)" : "none" }}
                        />
                        Calendario
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${viewMode === "mine" ? "btn-success" : "btn-outline-success"}`}
                        onClick={() => setViewMode("mine")}
                      >
                        <Image
                          src="/badge.svg"
                          alt=""
                          width={20}
                          height={20}
                          style={{ marginRight: 8, filter: viewMode === "mine" ? "brightness(0) invert(1)" : "none" }}
                        />
                        I miei turni
                      </button>
                    </div>
                  </div>
                  <div className="d-flex align-items-center gap-2 flex-wrap">
                    {viewMode === "standard" || viewMode === "calendar" ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-outline-success turny-icon-btn d-inline-flex align-items-center justify-content-center px-2"
                          aria-label="Riduci zoom visualizzazione"
                          title="Riduci zoom"
                          disabled={previewZoomIdx <= 0}
                          onClick={() => setPreviewZoomIdx((i) => Math.max(0, i - 1))}
                        >
                          <Image
                            src="/zoom_out_24dp_1F1F1F_FILL0_wght400_GRAD0_opsz24.svg"
                            alt=""
                            width={18}
                            height={18}
                            aria-hidden="true"
                          />
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-outline-success turny-icon-btn d-inline-flex align-items-center justify-content-center px-2"
                          aria-label="Ingrandisci zoom visualizzazione"
                          title="Ingrandisci zoom"
                          disabled={previewZoomIdx >= SCHEDULE_PREVIEW_ZOOM_LEVELS.length - 1}
                          onClick={() => setPreviewZoomIdx((i) => Math.min(SCHEDULE_PREVIEW_ZOOM_LEVELS.length - 1, i + 1))}
                        >
                          <Image
                            src="/zoom_in_24dp_1F1F1F_FILL0_wght400_GRAD0_opsz24.svg"
                            alt=""
                            width={18}
                            height={18}
                            aria-hidden="true"
                          />
                        </button>
                      </>
                    ) : null}
                    <button type="button" className="btn btn-sm btn-outline-secondary" onClick={printPreviewTablePdf}>
                      Stampa PDF
                    </button>
                    <button type="button" className="btn-close" aria-label="Chiudi" onClick={() => setPreviewOpen(false)} />
                  </div>
                </div>
                <div className="modal-body p-3">
                  {viewMode === "standard" ? (
                    <div className="w-100 overflow-x-auto" style={{ zoom: previewZoom }}>
                      <ScheduleReadonlyStandardTable
                        days={days}
                        shiftTypes={shiftTypes}
                        byCell={byCell}
                        memberById={previewMemberColorById}
                        isShiftActive={(ds, st) => shiftActive(ds, st as ShiftTypeCol)}
                        rowUndersupplied={
                          showGridControls
                            ? (dateStr) => understaffedDates.has(dateStr) || roleCompositionDates.has(dateStr)
                            : undefined
                        }
                        cellUndersupplied={
                          showGridControls
                            ? (dateStr, shiftTypeId) =>
                                understaffedCells.keys.has(`${dateStr}|${shiftTypeId}`) ||
                                roleCompositionIssues.keys.has(`${dateStr}|${shiftTypeId}`)
                            : undefined
                        }
                        tableRef={previewStandardTableRef}
                      />
                    </div>
                  ) : null}
                  {viewMode === "calendar" ? (
                    <div className="w-100 overflow-x-auto" style={{ zoom: previewZoom }}>
                      <ScheduleReadonlyCalendarWeeks
                        calendarWeekRows={previewCalendarWeekRows}
                        shiftTypes={shiftTypes}
                        byCell={byCell}
                        memberById={previewMemberColorById}
                        isShiftActive={(ds, st) => shiftActive(ds, st as ShiftTypeCol)}
                        rowUndersupplied={
                          showGridControls
                            ? (dateStr) => understaffedDates.has(dateStr) || roleCompositionDates.has(dateStr)
                            : undefined
                        }
                        cellUndersupplied={
                          showGridControls
                            ? (dateStr, shiftTypeId) =>
                                understaffedCells.keys.has(`${dateStr}|${shiftTypeId}`) ||
                                roleCompositionIssues.keys.has(`${dateStr}|${shiftTypeId}`)
                            : undefined
                        }
                        calendarRef={previewCalendarRef}
                      />
                    </div>
                  ) : null}
                  {viewMode === "mine" ? (
                    <div>
                      <div className="d-flex justify-content-between align-items-center gap-2 flex-wrap mb-3">
                        <h2 className="h6 fw-semibold mb-0">I miei turni</h2>
                        <button className="btn btn-sm btn-outline-success" onClick={downloadMyIcs} disabled={!myMember}>
                          Esporta ICS
                        </button>
                      </div>
                      {!myMember ? (
                        <p className="small text-secondary mb-0">Nessun profilo worker associato a questo calendario.</p>
                      ) : (
                        <>
                          <div className="row g-2 mb-3">
                            <div className="col-md-4"><div className="border rounded-3 p-3"><div className="small text-secondary">Persona</div><div className="fw-semibold">{myMember.label}</div></div></div>
                            <div className="col-md-4"><div className="border rounded-3 p-3"><div className="small text-secondary">Turni</div><div className="fw-semibold">{myAssignments.length}</div></div></div>
                            <div className="col-md-4"><div className="border rounded-3 p-3"><div className="small text-secondary">Ore totali</div><div className="fw-semibold">{Math.round(myHours * 10) / 10}</div></div></div>
                          </div>
                          <div className="table-responsive" ref={previewMineTableRef}>
                            <table className="table table-sm table-bordered mb-0">
                              <thead><tr><th>Data</th><th>Turno</th><th>Orario</th></tr></thead>
                              <tbody>
                                {myAssignments.map((a) => {
                                  const st = shiftTypes.find((s) => s.id === a.shiftTypeId);
                                  return (
                                    <tr key={`mine-${a.id}`}>
                                      <td>{formatDateIt(a.date)}</td>
                                      <td>{a.shiftTypeName}</td>
                                      <td>{st ? `${st.startTime} - ${st.endTime}` : "-"}</td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </>
                      )}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
          <div
            onClick={() => setPreviewOpen(false)}
            style={{ position: "fixed", inset: 0, backgroundColor: "rgba(0,0,0,0.06)", zIndex: 1040 }}
          />
        </>
      ) : null}
      {dragging ? (
        <div
          style={{
            position: "fixed",
            right: 14,
            bottom: 14,
            zIndex: 1055,
            background: "#1f7a3f",
            color: "#fff",
            borderRadius: 8,
            padding: "6px 10px",
            fontSize: 12,
            fontWeight: 600,
            pointerEvents: "none",
          }}
        >
          Rilascia sulla cella turno
        </div>
      ) : null}
    </div>
  );
}
