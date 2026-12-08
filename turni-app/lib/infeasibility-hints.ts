/**
 * Suggerimenti concreti quando la generazione è INFEASIBLE.
 * Preferisce «chi / giorno / cosa» alle frasi generiche.
 */

export type InfeasibilityHints = {
  stats: {
    slotsToCover: number;
    assignmentsAlreadyFixed: number;
    teamMembers: number;
    sumContractMaxShifts: number | null;
    maxMinStaffOnSingleSlot: number;
    monthlyUnavailable: number;
    monthlyRequired: number;
    coPresenceRules: number;
  };
  /** Problemi azionabili: titolo corto + una riga operativa. */
  suggestions: Array<{ id: string; title: string; body: string }>;
};

function utcDow(dateStr: string): number {
  return new Date(`${dateStr}T00:00:00.000Z`).getUTCDay();
}

function fmtIt(dateStr: string): string {
  const [y, m, d] = dateStr.split("-");
  if (!y || !m || !d) return dateStr;
  return `${d}/${m}/${y}`;
}

export type MonthlyConstraintHintInput = {
  memberId: string;
  memberName: string;
  type: string;
  value: unknown;
};

export function buildInfeasibilityHints(input: {
  dates: string[];
  shiftTypes: Array<{ id: string; name: string; minStaff: number; activeWeekdays: number[] }>;
  members: Array<{
    id: string;
    contractShiftsMonth: number | null;
    user: { firstName: string | null; lastName: string | null; email: string | null };
  }>;
  fixedAssignments: Array<{ date: string; shiftTypeId: string }>;
  monthlyConstraintsCount: number;
  monthlyUnavailable?: number;
  monthlyRequired?: number;
  coPresenceRules?: number;
  /** Dettaglio vincoli del periodo per elenco concreto. */
  monthlyDetails?: MonthlyConstraintHintInput[];
}): InfeasibilityHints {
  const monthlyUnavailable = input.monthlyUnavailable ?? 0;
  const monthlyRequired = input.monthlyRequired ?? 0;
  const coPresenceRules = input.coPresenceRules ?? 0;
  const fixedByCell = new Map<string, number>();
  for (const a of input.fixedAssignments) {
    const k = `${a.date}|${a.shiftTypeId}`;
    fixedByCell.set(k, (fixedByCell.get(k) ?? 0) + 1);
  }

  let slotsToCover = 0;
  let maxMinStaffOnSingleSlot = 0;
  for (const st of input.shiftTypes) {
    if (st.minStaff > maxMinStaffOnSingleSlot) maxMinStaffOnSingleSlot = st.minStaff;
  }

  for (const dateStr of input.dates) {
    const dow = utcDow(dateStr);
    for (const st of input.shiftTypes) {
      if (!st.activeWeekdays.includes(dow)) continue;
      const k = `${dateStr}|${st.id}`;
      const have = fixedByCell.get(k) ?? 0;
      slotsToCover += Math.max(0, st.minStaff - have);
    }
  }

  const teamMembers = input.members.length;
  let sumContractMaxShifts: number | null = 0;
  for (const m of input.members) {
    if (m.contractShiftsMonth == null) {
      sumContractMaxShifts = null;
      break;
    }
    sumContractMaxShifts += m.contractShiftsMonth;
  }

  const nameById = new Map(
    input.members.map((m) => {
      const n = `${m.user.firstName ?? ""} ${m.user.lastName ?? ""}`.trim();
      return [m.id, n || m.user.email || "—"] as const;
    }),
  );

  const suggestions: InfeasibilityHints["suggestions"] = [];
  const details = input.monthlyDetails ?? [];

  // Persone con tanti giorni interi non disponibili
  const offByMember = new Map<string, number>();
  for (const c of details) {
    if (c.type !== "UNAVAILABLE_DATE") continue;
    const date = (c.value as { date?: string } | null)?.date;
    if (!date) continue;
    offByMember.set(c.memberId, (offByMember.get(c.memberId) ?? 0) + 1);
  }
  const heavyOff = [...offByMember.entries()]
    .filter(([, n]) => n >= Math.max(3, input.dates.length - 5))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);
  for (const [mid, n] of heavyOff) {
    const who = nameById.get(mid) ?? mid;
    suggestions.push({
      id: `off-${mid}`,
      title: `${who}: troppi giorni rossi`,
      body: `${n} giorni interi non disponibili su ${input.dates.length}. Togli qualche rosso sulla scheda di questo mese se ti serve in servizio.`,
    });
  }

  // Slot critici: pochi disponibili vs minStaff (solo stima sui UNAVAILABLE_DATE)
  const unavailDate = new Map<string, Set<string>>();
  for (const c of details) {
    if (c.type !== "UNAVAILABLE_DATE") continue;
    const date = (c.value as { date?: string } | null)?.date;
    if (!date) continue;
    if (!unavailDate.has(c.memberId)) unavailDate.set(c.memberId, new Set());
    unavailDate.get(c.memberId)!.add(date);
  }
  let critSlots = 0;
  for (const dateStr of input.dates) {
    if (critSlots >= 8) break;
    const dow = utcDow(dateStr);
    for (const st of input.shiftTypes) {
      if (!st.activeWeekdays.includes(dow)) continue;
      const free = input.members.filter((m) => !unavailDate.get(m.id)?.has(dateStr)).length;
      if (free < st.minStaff) {
        suggestions.push({
          id: `slot-${dateStr}-${st.id}`,
          title: `${fmtIt(dateStr)} «${st.name}»: gente insufficiente`,
          body: `Servono ${st.minStaff}, stimati disponibili ${free} (solo giorni interi off). Allenta i rossi o abbassa il minimo.`,
        });
        critSlots += 1;
        if (critSlots >= 8) break;
      }
    }
  }

  if (teamMembers === 0) {
    suggestions.push({
      id: "no-members",
      title: "Nessuna persona attiva",
      body: "Aggiungi persone al calendario prima di generare.",
    });
  } else if (maxMinStaffOnSingleSlot > teamMembers) {
    suggestions.push({
      id: "min-staff-exceeds-team",
      title: "Minimo staff più alto del team",
      body: `Una fascia chiede ${maxMinStaffOnSingleSlot} persone, ma nel team ce ne sono ${teamMembers}.`,
    });
  }

  if (sumContractMaxShifts != null && slotsToCover > 0 && sumContractMaxShifts < slotsToCover) {
    suggestions.push({
      id: "sum-caps",
      title: "Massimali mensili troppo bassi",
      body: `Servono circa ${slotsToCover} assegnazioni, somma tetti = ${sumContractMaxShifts}. Alza i tetti o riduci i minimi.`,
    });
  }

  if (suggestions.length === 0) {
    suggestions.push({
      id: "generic",
      title: "Vincoli troppo stretti",
      body:
        "Controlla sulla griglia i DEVE e i giorni rossi delle persone. " +
        "I DEVE di questo mese vincono su ruoli e riposo-dopo-notte; restano bloccanti le sole indisponibilità e i conflitti tra DEVE della stessa persona.",
    });
  }

  // Nota utile se ci sono molti DEVE (non è un errore)
  if (monthlyRequired > 0 && suggestions.length < 10) {
    suggestions.push({
      id: "deve-note",
      title: `DEVE del periodo: ${monthlyRequired}`,
      body: "I DEVE di questo mese sono eccezioni volute: battono composizione ruoli e riposo dopo notte. Non toglierli se sono intenzionali.",
    });
  }

  return {
    stats: {
      slotsToCover,
      assignmentsAlreadyFixed: input.fixedAssignments.length,
      teamMembers,
      sumContractMaxShifts,
      maxMinStaffOnSingleSlot,
      monthlyUnavailable,
      monthlyRequired,
      coPresenceRules,
    },
    suggestions,
  };
}
