"""
CP-SAT (OR-Tools) per Turny — input JSON da Next (`problem`).

Obiettivo «best effort»: copertura minima e massimali contrattuali sono soft (penalità + alert);
**Obblighi scheda del periodo** (requiredDates / requiredShifts = DEVE sul mese) sono HARD e
**vincono sempre** sui vincoli generali: composizione ruoli, riposo dopo notte, giorni consecutivi
e regole giorno→giorno sul giorno DEVE. Se metti 3 DEVE su una fascia da 2, restano 3.
Co-presenza «insieme» / «non insieme» e i vincoli tra giorni (fuori DEVE) sono preferiti ma rilassabili.
Copertura sotto minimo resta soft. Indisponibilità restano rigide (salvo unlock/DEVE sullo stesso slot).
Il bilanciamento turni tra persone normali è affidato a W_SPREAD (gap max−min, esclusi extra disponibilità).
Extra disponibilità: priorità al riempimento del tetto (W_EXTRA_UNDER), preferenza sulle assegnazioni
(W_EXTRA_SLOT), tetto mensile superabile con penalità bassa (W_EXTRA_OVER) per chiudere buchi organici;
i normali non superano il tetto salvo penalità alta (W_CAP_M).
"""

from __future__ import annotations

import copy
import datetime as dt
import random
from typing import Any

from ortools.sat.python import cp_model


def _fmt_date_it(date_str: str) -> str:
    """Es. 2026-04-30 → 30/04/2026."""
    d = dt.date.fromisoformat(date_str)
    return f"{d.day:02d}/{d.month:02d}/{d.year}"


def _dow_relaxed_plain_message(meta: dict[str, Any]) -> str:
    """Testo per responsabili non tecnici (report / UI)."""
    kind = str(meta.get("ruleKind", ""))
    lbl = str(meta.get("memberLabel", "?"))
    fd = _fmt_date_it(str(meta.get("fromDate", "")))
    td = _fmt_date_it(str(meta.get("toDate", "")))
    rname = meta.get("ruleName")
    rbit = f"«{rname}»" if rname else "una regola del calendario sui giorni della settimana"
    if kind == "DAY_IMPLIES_DAY":
        return (
            f"Persona coinvolta: {lbl}. {rbit} collega il giorno {fd} al giorno {td}: in sintesi, se si lavora "
            f"in modo coerente il primo giorno, il calendario si aspetta anche un impegno il secondo. "
            f"Per chiudere il piano il motore ha dovuto accettare un’eccezione su questo legame in un caso concreto: "
            f"conviene rivedere a mano i turni di {lbl} intorno al {fd} e al {td}."
        )
    if kind == "DAY_EXCLUDES_DAY":
        return (
            f"Persona coinvolta: {lbl}. {rbit} dice di non lavorare sia il {fd} sia il {td}. "
            f"Per completare le assegnazioni il sistema ha dovuto applicare un’eccezione. "
            f"Controlla visivamente quelle due date per {lbl}."
        )
    return (
        f"Persona: {lbl}. Regola tra giorni ({kind}), date {fd} e {td}. "
        f"Il motore ha applicato un’eccezione: verifica a mano."
    )


def js_utcdow_from_iso(date_str: str) -> int:
    """Allineamento a JS Date.getUTCDay(): domenica=0, sabato=6."""
    d = dt.date.fromisoformat(date_str)
    w = d.weekday()  # lun=0 ... dom=6
    return (w + 1) % 7


def _bump_contract_caps(members: list[dict[str, Any]], bump: int) -> list[dict[str, Any]]:
    """Incremento omogeneo (+bump) su ogni tetto mensile già definito nella scheda membro."""
    out = copy.deepcopy(members)
    for m in out:
        for key in (
            "maxShiftsMonth",
            "maxNightsMonth",
            "maxSaturdaysMonth",
            "maxSundaysMonth",
            "maxWeekendDaysMonth",
        ):
            v = m.get(key)
            if v is not None and isinstance(v, (int, float)):
                m[key] = int(v) + bump
    return out


def _bump_consecutive(members: list[dict[str, Any]], extra: int) -> list[dict[str, Any]]:
    out = copy.deepcopy(members)
    for m in out:
        k = int(m.get("maxConsecutiveDays") or 6)
        m["maxConsecutiveDays"] = max(1, k + extra)
    return out


def _member_display(m: dict[str, Any]) -> str:
    return str(m.get("label") or m.get("id") or "?")


def _pressure_alerts_for_problem(problem: dict[str, Any], *, limit: int = 12) -> list[dict[str, Any]]:
    """Messaggi concreti quando CP-SAT è INFEASIBLE: chi/dove è troppo stretto."""
    dates = [str(d) for d in (problem.get("dates") or [])]
    shift_types = list(problem.get("shiftTypes") or [])
    members = list(problem.get("members") or [])
    if not dates or not shift_types or not members:
        return []

    holiday_map: dict[str, dict[str, Any]] = {}
    for h in problem.get("holidayOverrides") or []:
        if not isinstance(h, dict):
            continue
        dte = str(h.get("date") or "")
        if not dte:
            continue
        holiday_map[dte] = {
            "mode": str(h.get("mode") or ""),
            "shiftTypeIds": {str(x) for x in (h.get("shiftTypeIds") or []) if str(x)},
        }

    alerts: list[dict[str, Any]] = []

    # Persone quasi sempre non disponibili nel periodo
    for m in members:
        un_dates = {str(x) for x in (m.get("unavailableDates") or [])}
        n_off = len(un_dates)
        if n_off >= max(3, len(dates) - 5):
            alerts.append(
                {
                    "type": "PRESSURE_MEMBER_OFF",
                    "message": (
                        f"{_member_display(m)}: non disponibile quasi tutto il periodo "
                        f"({n_off}/{len(dates)} giorni interi off). "
                        "Se ti serve in griglia, togli qualche rosso sulla scheda di questo mese."
                    ),
                    "memberId": str(m.get("id") or ""),
                }
            )
    # Celle con pochissime persone libere rispetto al minStaff
    for dte in dates:
        dow = js_utcdow_from_iso(dte)
        ho = holiday_map.get(dte)
        for st in shift_types:
            sid = str(st["id"])
            aw = st.get("activeWeekdays") or []
            if ho:
                hm = str(ho["mode"])
                if hm in ("CLOSED", "FESTIVO", "CUSTOM"):
                    if sid not in ho["shiftTypeIds"]:
                        continue
                elif hm == "SUNDAY_LIKE":
                    if 0 not in aw:
                        continue
                elif dow not in aw:
                    continue
            elif dow not in aw:
                continue
            min_staff = int(st.get("minStaff") or 1)
            free: list[str] = []
            for m in members:
                if dte in set(str(x) for x in (m.get("unavailableDates") or [])):
                    # DEVE sul giorno/turno sblocca
                    req_dates = {str(x) for x in (m.get("requiredDates") or [])}
                    req_pairs = {
                        f"{str(r.get('date'))}|{str(r.get('shiftTypeId'))}"
                        for r in (m.get("requiredShifts") or [])
                        if isinstance(r, dict)
                    }
                    if dte not in req_dates and f"{dte}|{sid}" not in req_pairs:
                        continue
                blocked_shift = False
                for p in m.get("unavailableShifts") or []:
                    if str(p.get("date")) == dte and str(p.get("shiftTypeId")) == sid:
                        req_pairs = {
                            f"{str(r.get('date'))}|{str(r.get('shiftTypeId'))}"
                            for r in (m.get("requiredShifts") or [])
                            if isinstance(r, dict)
                        }
                        if f"{dte}|{sid}" not in req_pairs:
                            blocked_shift = True
                            break
                if blocked_shift:
                    continue
                free.append(_member_display(m))
            if len(free) < min_staff:
                st_name = str(st.get("name") or sid)
                alerts.append(
                    {
                        "type": "PRESSURE_SLOT",
                        "message": (
                            f"{_fmt_date_it(dte)} «{st_name}»: servono {min_staff}, "
                            f"disponibili {len(free)}"
                            + (f" ({', '.join(free)})" if free else " (nessuno)")
                            + ". Allenta i rossi di quel giorno o abbassa il minimo."
                        ),
                        "date": dte,
                        "shiftTypeId": sid,
                    }
                )

    # Dedup per message, mantieni ordine
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for a in alerts:
        msg = str(a.get("message") or "")
        if not msg or msg in seen:
            continue
        seen.add(msg)
        out.append(a)
        if len(out) >= limit:
            break
    return out


def _single_cp_solve(
    problem: dict[str, Any],
    schedule_id: str,
    *,
    relaxation_preface: list[dict[str, Any]] | None = None,
    time_limit_sec: float = 45.0,
) -> dict[str, Any]:
    dates = problem.get("dates") or []
    if not dates:
        return {
            "status": "MODEL_INVALID",
            "message": "problem.dates vuoto.",
        }

    shift_types: list[dict[str, Any]] = problem.get("shiftTypes") or []
    members: list[dict[str, Any]] = problem.get("members") or []
    fixed: list[dict[str, Any]] = problem.get("fixedAssignments") or []
    rest_after_night = bool(problem.get("restAfterNight", True))
    rest_days_after_night: int = int(problem.get("restDaysAfterNight", 1))
    co_rules: list[dict[str, Any]] = problem.get("coPresenceRules") or []
    dow_rules: list[dict[str, Any]] = problem.get("dowRules") or []

    st_by_id = {str(st["id"]): st for st in shift_types}
    D = len(dates)
    M = len(members)
    S = len(shift_types)
    if M == 0 or S == 0:
        return {"status": "MODEL_INVALID", "message": "Nessun membro o tipo turno."}

    holiday_raw = problem.get("holidayOverrides") or []
    holiday_map: dict[str, dict[str, Any]] = {}
    for h in holiday_raw:
        if not isinstance(h, dict):
            continue
        dte = str(h.get("date", ""))
        if not dte:
            continue
        mode = str(h.get("mode", "SUNDAY_LIKE")).upper()
        stids = [str(x) for x in (h.get("shiftTypeIds") or []) if str(x)]
        holiday_map[dte] = {"mode": mode, "shiftTypeIds": set(stids)}

    festivo_dates = set(str(x) for x in (problem.get("festivoDates") or []) if str(x))

    def counts_as_festivo_day(dte: str) -> bool:
        return js_utcdow_from_iso(dte) == 0 or dte in festivo_dates

    fixed_cell: dict[tuple[str, str], int] = {}
    fixed_md: list[list[bool]] = [[False] * D for _ in range(M)]
    fixed_night_md: list[list[bool]] = [[False] * D for _ in range(M)]
    mid_by_cal = {str(members[mi]["id"]): mi for mi in range(M)}

    fixed_tot = [0] * M
    fixed_nights = [0] * M
    fixed_sats = [0] * M
    fixed_festive_days = [0] * M
    fixed_we = [0] * M
    fixed_festive_seen: list[set[str]] = [set() for _ in range(M)]
    fixed_by_ms = [[0] * S for _ in range(M)]

    for fa in fixed:
        dte = str(fa.get("date", ""))
        sid = str(fa.get("shiftTypeId", ""))
        if sid not in st_by_id:
            return {
                "status": "MODEL_INVALID",
                "message": "fixedAssignments riferisce turno inesistente.",
            }
        if bool(fa.get("isGuestFixed")):
            fixed_cell[(dte, sid)] = fixed_cell.get((dte, sid), 0) + 1
            continue
        mid_cal = str(fa.get("memberId", "") or "")
        if mid_cal not in mid_by_cal:
            return {
                "status": "MODEL_INVALID",
                "message": "fixedAssignments riferisce membro inesistente.",
            }
        mi = mid_by_cal[mid_cal]
        si_fix = next(i for i, st in enumerate(shift_types) if str(st["id"]) == sid)
        fixed_by_ms[mi][si_fix] += 1
        fixed_cell[(dte, sid)] = fixed_cell.get((dte, sid), 0) + 1
        di = dates.index(dte)
        fixed_md[mi][di] = True
        fixed_tot[mi] += 1
        st = st_by_id[sid]
        if bool(st.get("isNight")):
            fixed_night_md[mi][di] = True
            fixed_nights[mi] += 1
        dow = js_utcdow_from_iso(dte)
        is_we = False
        if dow == 6:
            fixed_sats[mi] += 1
            is_we = True
        if counts_as_festivo_day(dte):
            if dte not in fixed_festive_seen[mi]:
                fixed_festive_seen[mi].add(dte)
                fixed_festive_days[mi] += 1
            if dow in (0, 6):
                is_we = True
        elif bool(st.get("countsAsWeekend")) and dow in (5, 6, 0):
            is_we = True
        if is_we:
            fixed_we[mi] += 1

    # Giorni con obbligo DEVE (data e/o turno): servono a rilassare altri vincoli solo su queste scelte esplicite.
    deve_day: list[list[bool]] = [[False] * D for _ in range(M)]
    for mi in range(M):
        m = members[mi]
        for dte_raw in m.get("requiredDates") or []:
            dte = str(dte_raw)
            if dte in dates:
                deve_day[mi][dates.index(dte)] = True
        for req in m.get("requiredShifts") or []:
            if not isinstance(req, dict):
                continue
            dte = str(req.get("date", ""))
            if dte in dates:
                deve_day[mi][dates.index(dte)] = True

    req_shift_cnt: list[list[int]] = [[0] * D for _ in range(M)]
    for mi in range(M):
        m = members[mi]
        for req in m.get("requiredShifts") or []:
            if not isinstance(req, dict):
                continue
            dte = str(req.get("date", ""))
            if dte not in dates:
                continue
            di = dates.index(dte)
            req_shift_cnt[mi][di] += 1

    # Celle giorno×turno dove un membro ha REQUIRED_SHIFT non già soddisfatto da un fisso:
    # servono variabili x anche se min_staff è già coperto solo dai fissi degli altri.
    required_shift_cells: dict[tuple[int, int], set[int]] = {}
    for mi in range(M):
        mid_cal = str(members[mi]["id"])
        for req in members[mi].get("requiredShifts") or []:
            if not isinstance(req, dict):
                continue
            dte = str(req.get("date", ""))
            sid = str(req.get("shiftTypeId", ""))
            if dte not in dates or sid not in st_by_id:
                continue
            di = dates.index(dte)
            si_match = next((i for i, st in enumerate(shift_types) if str(st["id"]) == sid), None)
            if si_match is None:
                continue
            dow = js_utcdow_from_iso(dte)
            ho_req = holiday_map.get(dte)
            if ho_req:
                hm = str(ho_req["mode"])
                if hm in ("CLOSED", "FESTIVO"):
                    if sid not in ho_req["shiftTypeIds"]:
                        continue
                elif hm == "CUSTOM":
                    if sid not in ho_req["shiftTypeIds"]:
                        continue
                elif hm == "SUNDAY_LIKE":
                    if 0 not in shift_types[si_match].get("activeWeekdays", []):
                        continue
            elif dow not in shift_types[si_match].get("activeWeekdays", []):
                continue
            ok_fixed = any(
                str(fa.get("memberId", "")) == mid_cal
                and str(fa.get("date", "")) == dte
                and str(fa.get("shiftTypeId", "")) == sid
                for fa in fixed
            )
            if ok_fixed:
                continue
            required_shift_cells.setdefault((di, si_match), set()).add(mi)

    need: dict[tuple[int, int], int] = {}
    active_cells: list[tuple[int, int]] = []
    for di, dte in enumerate(dates):
        dow = js_utcdow_from_iso(dte)
        ho = holiday_map.get(dte)
        for si, st in enumerate(shift_types):
            sid = str(st["id"])
            aw = st.get("activeWeekdays", [])
            if ho:
                hm = str(ho["mode"])
                if hm in ("CLOSED", "FESTIVO"):
                    allowed = ho["shiftTypeIds"]
                    if not allowed:
                        continue
                    if sid not in allowed:
                        continue
                elif hm == "SUNDAY_LIKE":
                    if 0 not in aw:
                        continue
                elif hm == "CUSTOM":
                    if sid not in ho["shiftTypeIds"]:
                        continue
                else:
                    if dow not in aw:
                        continue
            elif dow not in aw:
                continue
            min_staff = int(st.get("minStaff", 1))
            have = fixed_cell.get((dte, sid), 0)
            base_n = max(0, min_staff - have)
            req_here = required_shift_cells.get((di, si), set())
            n = max(base_n, len(req_here))
            if n > 0:
                need[(di, si)] = n
                active_cells.append((di, si))

    assignments_out: list[dict[str, str]] = []

    if not active_cells:
        cal = _calendar_out(schedule_id or str(problem.get("scheduleId", "")), assignments_out, "OPTIMAL")
        return {"status": "OPTIMAL", "message": "Nessun slot da riempire.", "calendar": cal, "assignments": assignments_out, "alerts": []}

    st_id_at = [str(st["id"]) for st in shift_types]
    mem_id_at = [str(members[mi]["id"]) for mi in range(M)]

    def _member_label(mi: int) -> str:
        return str(members[mi].get("label") or members[mi].get("id") or "?")

    extra_mi = [bool(members[mi].get("extraAvailability")) for mi in range(M)]

    pre_alerts: list[dict[str, Any]] = []
    for msg in problem.get("roleSetupWarnings") or []:
        if isinstance(msg, str) and msg.strip():
            pre_alerts.append(
                {
                    "type": "ROLE_COVERAGE_IMPOSSIBLE",
                    "message": msg.strip(),
                }
            )
    big = D * S + (max(fixed_tot) if fixed_tot else 0) + 20

    # Pesi: copertura sotto minimo, poi massimali contrattuali, poi equità.
    W_COVER = 50_000_000
    # ALWAYS_WITH sotto W_COVER: meglio buco organico che INFEASIBLE globale.
    W_ALWAYS_WITH_VIOL = 44_000_000
    # NEVER_WITH sopra W_COVER: meglio slot vuoto che due persone incompatibili insieme.
    W_NEVER_WITH_VIOL = 55_000_000
    W_DOW_RULE_VIOL = 43_000_000
    W_CAP_M = 28_000_000
    W_CAP_N = 26_000_000
    W_CAP_DOW = 24_000_000
    W_CAP_WE = 24_000_000
    # Extra disponibilità: riempimento tetto, preferenza slot, sforamento tetto solo a basso costo.
    W_EXTRA_UNDER = 6_000
    W_EXTRA_OVER = 800
    W_EXTRA_SLOT = 1_500

    model = cp_model.CpModel()
    obj_terms: list[cp_model.LinearExpr] = []

    def hard_blocked(mi: int, di: int, si: int) -> bool:
        m = members[mi]
        st = shift_types[si]
        dte = dates[di]
        dow = js_utcdow_from_iso(dte)
        sid = str(st["id"])
        unlock_days = set(m.get("weekdayUnlockDates") or [])
        unlock_shifts = set(str(x) for x in (m.get("shiftGenericUnlock") or []))
        pair = f"{dte}|{sid}"
        req_dates = set(m.get("requiredDates") or [])
        req_shift_pairs = set(
            f"{str(r.get('date'))}|{str(r.get('shiftTypeId'))}"
            for r in (m.get("requiredShifts") or [])
            if isinstance(r, dict)
        )
        day_unlocked = dte in unlock_days or dte in req_dates or pair in req_shift_pairs
        shift_unlocked = pair in unlock_shifts or pair in req_shift_pairs or day_unlocked

        if dte in set(m.get("unavailableDates") or []):
            if not day_unlocked:
                return True
        for p in m.get("unavailableShifts") or []:
            if str(p.get("date")) == dte and str(p.get("shiftTypeId")) == sid:
                if not shift_unlocked:
                    return True
        wd_shift_key = f"{dow}|{sid}"
        if wd_shift_key in set(m.get("unavailableWeekdayShiftHard") or []):
            if dte not in festivo_dates and not shift_unlocked:
                return True
        if sid in set(m.get("unavailableShiftTypeIdsHard") or []):
            if not shift_unlocked:
                return True
        if dow in set(m.get("unavailableWeekdaysHard") or []):
            if dte not in festivo_dates and not day_unlocked:
                return True
        if fixed_md[mi][di]:
            return True
        return False

    def soft_penalty(mi: int, di: int, si: int) -> int:
        m = members[mi]
        dte = dates[di]
        dow = js_utcdow_from_iso(dte)
        sid = str(shift_types[si]["id"])
        pen = 0
        unlock_days = set(m.get("weekdayUnlockDates") or [])
        unlock_shifts = set(str(x) for x in (m.get("shiftGenericUnlock") or []))
        pair = f"{dte}|{sid}"
        req_dates = set(m.get("requiredDates") or [])
        req_shift_pairs = set(
            f"{str(r.get('date'))}|{str(r.get('shiftTypeId'))}"
            for r in (m.get("requiredShifts") or [])
            if isinstance(r, dict)
        )
        day_unlocked = dte in unlock_days or dte in req_dates or pair in req_shift_pairs
        shift_unlocked = pair in unlock_shifts or pair in req_shift_pairs or day_unlocked
        if sid in set(m.get("unavailableShiftTypeIdsSoft") or []):
            if not shift_unlocked:
                pen += 1
        if dow in set(m.get("unavailableWeekdaysSoft") or []):
            if not day_unlocked:
                pen += 1
        return pen

    x: dict[tuple[int, int, int], cp_model.IntVar] = {}
    for di, si in active_cells:
        for mi in range(M):
            x[(mi, di, si)] = model.NewBoolVar(f"x_{mi}_{di}_{si}")
            if hard_blocked(mi, di, si):
                model.Add(x[(mi, di, si)] == 0)

    # DEVE impossibili: esci subito con messaggi chiari (evita hw=0 e hw=1 insieme).
    br_req: list[dict[str, Any]] = []
    for mi in range(M):
        m = members[mi]
        mid_cal = str(members[mi]["id"])
        label = _member_label(mi)
        for dte_raw in m.get("requiredDates") or []:
            dte = str(dte_raw)
            if dte not in dates:
                continue
            di = dates.index(dte)
            if fixed_md[mi][di]:
                continue
            xs_day = [x[(mi, di, si)] for si in range(S) if (mi, di, si) in x]
            if not xs_day:
                br_req.append(
                    {
                        "type": "REQ_DATE_IMPOSSIBLE",
                        "message": f"{label}: obbligo di lavorare il {dte} non realizzabile "
                        "(nessuna fascia attiva quel giorno o tutti gli slot bloccati per questa persona).",
                        "memberId": mid_cal,
                        "date": dte,
                    }
                )
        for req in m.get("requiredShifts") or []:
            if not isinstance(req, dict):
                continue
            dte = str(req.get("date", ""))
            sid = str(req.get("shiftTypeId", ""))
            if dte not in dates or sid not in st_by_id:
                continue
            di = dates.index(dte)
            si_match = next((i for i, st in enumerate(shift_types) if str(st["id"]) == sid), None)
            if si_match is None:
                continue
            st_name = str(st_by_id[sid].get("name") or sid)
            ok_fixed = any(
                str(fa.get("memberId", "")) == mid_cal
                and str(fa.get("date", "")) == dte
                and str(fa.get("shiftTypeId", "")) == sid
                for fa in fixed
            )
            if ok_fixed:
                continue
            if (mi, di, si_match) not in x:
                br_req.append(
                    {
                        "type": "REQ_SHIFT_IMPOSSIBLE",
                        "message": f"{label}: obbligo turno «{st_name}» il {dte} non assegnabile "
                        "(tipo non attivo quel giorno o non in elenco slot).",
                        "memberId": mid_cal,
                        "date": dte,
                        "shiftTypeId": sid,
                    }
                )
            elif hard_blocked(mi, di, si_match):
                br_req.append(
                    {
                        "type": "REQ_SHIFT_CONFLICT",
                        "message": f"{label}: obbligo turno «{st_name}» il {dte} è in conflitto con "
                        "indisponibilità, fisso o altro blocco.",
                        "memberId": mid_cal,
                        "date": dte,
                        "shiftTypeId": sid,
                    }
                )
    if br_req:
        return {
            "status": "INFEASIBLE",
            "message": "Alcuni obblighi DEVE del periodo sono incompatibili con indisponibilità, "
            "fissi o giorni/tipi turno non attivi. Correggi la scheda sulla griglia.",
            "alerts": br_req,
        }

    cover_slacks: list[tuple[cp_model.IntVar, int, str, str, str]] = []
    cover_slack_by_cell: dict[tuple[int, int], cp_model.IntVar] = {}
    for di, si in active_cells:
        n = need[(di, si)]
        slack = model.NewIntVar(0, n, f"cov_sl_{di}_{si}")
        cover_slack_by_cell[(di, si)] = slack
        x_sum_terms = [x[(mi, di, si)] for mi in range(M)]
        max_s = shift_types[si].get("maxStaff")
        have_fixed = fixed_cell.get((dates[di], st_id_at[si]), 0)
        # I DEVE del periodo possono superare minStaff/maxStaff: n già include len(required).
        if max_s is not None and isinstance(max_s, (int, float)):
            cap_new = max(n, max(0, int(max_s) - have_fixed))
            model.Add(sum(x_sum_terms) + slack >= n)
            model.Add(sum(x_sum_terms) <= cap_new)
        else:
            # Senza maxStaff: esattamente n (minStaff o più se ci sono DEVE in eccesso).
            model.Add(sum(x_sum_terms) + slack == n)
        obj_terms.append(W_COVER * slack)
        dte = dates[di]
        sn = str(shift_types[si].get("name") or st_id_at[si])
        cover_slacks.append((slack, n, dte, sn, str(st_id_at[si])))

    # Composizione per ruolo. Con `roleCompositionHard`: cap rigido (mai mix errato) + solo persone
    # con ruolo ammesso; il riempimento organico è guidato dal solo slack copertura (W_COVER), senza
    # penalità ruolo duplicate sullo stesso buco. Senza hard: slack ruolo soft aggiuntivo.
    role_slacks: list[tuple[cp_model.IntVar, int, str, str, str, str]] = []
    for di, si in active_cells:
        st = shift_types[si]
        rc = st.get("roleCoverage") or []
        if not isinstance(rc, list) or not rc:
            continue
        role_hard = bool(st.get("roleCompositionHard"))
        dte = dates[di]
        sid = str(st_id_at[si])
        st_name = str(st.get("name") or sid)
        have_fixed = fixed_cell.get((dte, sid), 0)
        min_staff = int(st.get("minStaff", 1))
        cap_total = max(0, min_staff)

        # Se la cella è già piena di fissi (membri + extra), non possiamo aggiungere persone.
        # In quel caso: se non soddisfa i minimi ruolo → alert, niente vincolo.
        if have_fixed >= cap_total:
            # stimiamo quanti fissi "contano" per ruolo guardando i fixedAssignments membri (no extra)
            fixed_mis = []
            for fa in fixed:
                if str(fa.get("date", "")) != dte or str(fa.get("shiftTypeId", "")) != sid:
                    continue
                if bool(fa.get("isGuestFixed")):
                    continue
                mid_cal = str(fa.get("memberId", "") or "")
                if mid_cal and mid_cal in mid_by_cal:
                    fixed_mis.append(mid_by_cal[mid_cal])

            for rr in rc:
                if not isinstance(rr, dict):
                    continue
                role = str(rr.get("role") or "").strip()
                member_ids = [str(x) for x in (rr.get("memberIds") or []) if str(x)]
                min_cnt = int(rr.get("minCount") or 0)
                if min_cnt <= 0:
                    continue
                if not member_ids:
                    pre_alerts.append(
                        {
                            "type": "ROLE_COVERAGE_IMPOSSIBLE",
                            "message": f"Composizione ruoli in {st_name} il {dte}: nessun membro con ruolo «{role}» in anagrafica.",
                            "date": dte,
                            "shiftTypeId": sid,
                            "role": role,
                        }
                    )
                    continue
                member_set = set(member_ids)
                have_role = 0
                for mi in fixed_mis:
                    mid = str(members[mi].get("id") or "")
                    if mid in member_set:
                        have_role += 1
                if have_role < min_cnt:
                    pre_alerts.append(
                        {
                            "type": "ROLE_COVERAGE_BYPASSED",
                            "message": f"Composizione ruoli non rispettata in {st_name} il {dte}: manca {role}. "
                            "La cella è piena di assegnazioni manuali, quindi il motore non può correggere.",
                            "date": dte,
                            "shiftTypeId": sid,
                            "role": role,
                            "need": min_cnt,
                            "have": have_role,
                        }
                    )
            continue

        if role_hard:
            # DEVE del periodo vincono sulla composizione ruoli: eccezioni ammesse (es. degenza in fascia PS).
            req_mis = required_shift_cells.get((di, si), set())
            allowed_ids: set[str] = set()
            roles_info: list[tuple[str, set[str], int]] = []
            for rr0 in rc:
                if not isinstance(rr0, dict):
                    continue
                role0 = str(rr0.get("role") or "").strip()
                member_ids0 = [str(xid) for xid in (rr0.get("memberIds") or []) if str(xid)]
                min_cnt0 = int(rr0.get("minCount") or 0)
                if min_cnt0 <= 0 or not role0:
                    continue
                if not member_ids0:
                    pre_alerts.append(
                        {
                            "type": "ROLE_COVERAGE_IMPOSSIBLE",
                            "message": f"Composizione ruoli in {st_name} il {dte}: nessun membro con ruolo «{role0}» in anagrafica.",
                            "date": dte,
                            "shiftTypeId": sid,
                            "role": role0,
                        }
                    )
                    continue
                allowed_ids.update(member_ids0)
                member_set0 = set(member_ids0)
                fixed_role0 = 0
                for fa in fixed:
                    if str(fa.get("date", "")) != dte or str(fa.get("shiftTypeId", "")) != sid:
                        continue
                    if bool(fa.get("isGuestFixed")):
                        continue
                    mid_cal0 = str(fa.get("memberId", "") or "")
                    if mid_cal0 and mid_cal0 in member_set0:
                        fixed_role0 += 1
                n_need0 = max(0, min_cnt0 - fixed_role0)
                if n_need0 > 0:
                    roles_info.append((role0, member_set0, n_need0))

            for mi in range(M):
                mid = str(members[mi].get("id") or "")
                # Chi ha DEVE su questa cella resta assegnabile anche fuori ruolo (eccezione del periodo).
                if mid not in allowed_ids and mi not in req_mis and (mi, di, si) in x:
                    model.Add(x[(mi, di, si)] == 0)

            # Una persona copre al massimo UN ruolo per cella (PS+degenza insieme ≠ 2 posti).
            # I DEVE fuori ruolo non entrano nei role_fills: occupano posti «eccezione».
            role_fills: dict[tuple[int, str], cp_model.IntVar] = {}
            for mi in range(M):
                if (mi, di, si) not in x:
                    continue
                mid = str(members[mi].get("id") or "")
                eligible = [role0 for role0, mset0, _ in roles_info if mid in mset0]
                if not eligible:
                    continue
                if len(eligible) == 1:
                    role0 = eligible[0]
                    b = model.NewBoolVar(f"rf_{di}_{si}_{mi}_{role0[:12]}")
                    model.Add(b == x[(mi, di, si)])
                    role_fills[(mi, role0)] = b
                else:
                    fills: list[cp_model.IntVar] = []
                    for role0 in eligible:
                        b = model.NewBoolVar(f"rf_{di}_{si}_{mi}_{role0[:12]}")
                        role_fills[(mi, role0)] = b
                        fills.append(b)
                        model.AddImplication(b, x[(mi, di, si)])
                    model.Add(sum(fills) == x[(mi, di, si)])

            for role0, mset0, n_need0 in roles_info:
                rv = [role_fills[(mi, role0)] for mi in range(M) if (mi, role0) in role_fills]
                # Upper: composizione ordinaria (n_need0), alzata solo se i DEVE del periodo
                # forzano più gente di quel ruolo (es. 3 DEVE PS su fascia da 2).
                n_req_role = sum(
                    1 for mi in req_mis if str(members[mi].get("id") or "") in mset0
                )
                ub = max(n_need0, n_req_role)
                if rv:
                    model.Add(sum(rv) <= ub)
                slack_cap = max(n_need0, ub)
                slack = model.NewIntVar(0, slack_cap, f"role_sl_{di}_{si}_{role0[:12]}")
                if rv:
                    model.Add(sum(rv) + slack >= n_need0)
                else:
                    model.Add(slack >= n_need0)
                # Con DEVE sul periodo la composizione resta preferita, non bloccante.
                w_role = (W_COVER // 4) if not req_mis else (W_COVER // 20)
                obj_terms.append(w_role * slack)
                role_slacks.append((slack, n_need0, dte, st_name, sid, role0))
            continue

        for rr in rc:
            if not isinstance(rr, dict):
                continue
            role = str(rr.get("role") or "").strip()
            member_ids = [str(x) for x in (rr.get("memberIds") or []) if str(x)]
            min_cnt = int(rr.get("minCount") or 0)
            if min_cnt <= 0:
                continue

            member_set = set(member_ids)
            fixed_role = 0
            for fa in fixed:
                if str(fa.get("date", "")) != dte or str(fa.get("shiftTypeId", "")) != sid:
                    continue
                if bool(fa.get("isGuestFixed")):
                    continue
                mid_cal = str(fa.get("memberId", "") or "")
                if mid_cal and mid_cal in member_set:
                    fixed_role += 1

            n_need = max(0, min_cnt - fixed_role)
            if n_need <= 0:
                continue

            role_vars = []
            for mi in range(M):
                mid = str(members[mi].get("id") or "")
                if mid in member_set and (mi, di, si) in x:
                    role_vars.append(x[(mi, di, si)])

            if not member_ids:
                pre_alerts.append(
                    {
                        "type": "ROLE_COVERAGE_IMPOSSIBLE",
                        "message": f"Composizione ruoli in {st_name} il {dte}: nessun membro con ruolo «{role}» in anagrafica.",
                        "date": dte,
                        "shiftTypeId": sid,
                        "role": role,
                    }
                )
                continue

            slack = model.NewIntVar(0, n_need, f"role_sl_{di}_{si}_{role}")
            if role_vars:
                model.Add(sum(role_vars) + slack >= n_need)
            else:
                model.Add(slack >= n_need)
            obj_terms.append((W_COVER + 2_000_000) * slack)
            role_slacks.append((slack, n_need, dte, st_name, sid, role))

    # Co-presenza: ALWAYS e NEVER sono soft (rilassabili, default) o hard (mai violabili) in base a weight.
    # Soft: penalità nell'obiettivo + alert. Hard: vincolo diretto; INFEASIBLE se impossibile rispettarlo.
    aw_relax_idx = 0
    nev_relax_idx = 0
    always_with_slacks: list[tuple[cp_model.IntVar, str, str, str, str]] = []
    never_with_slacks: list[tuple[cp_model.IntVar, str, str, str, str]] = []
    if co_rules:
        for rr in co_rules:
            if not isinstance(rr, dict):
                continue
            kind = str(rr.get("kind") or "")
            if kind not in ("ALWAYS_WITH", "NEVER_WITH"):
                continue
            if_ids = [str(v) for v in (rr.get("ifMemberIds") or []) if str(v)]
            then_ids = [str(v) for v in (rr.get("thenMemberIds") or []) if str(v)]
            if not if_ids or not then_ids:
                continue
            if_mis = [mid_by_cal[i] for i in if_ids if i in mid_by_cal]
            then_mis = [mid_by_cal[i] for i in then_ids if i in mid_by_cal]
            if not if_mis or not then_mis:
                continue
            rule_dates = rr.get("dates") or []
            date_set = set(str(d) for d in rule_dates if isinstance(d, str) and d)
            include_shift_ids = set(str(v) for v in (rr.get("shiftTypeIds") or []) if str(v))
            exclude_shift_ids = set(str(v) for v in (rr.get("excludeShiftTypeIds") or []) if str(v))
            is_hard_co = str(rr.get("weight", "SOFT")).upper() == "HARD"

            for di, dte in enumerate(dates):
                if date_set and dte not in date_set:
                    continue
                for si in range(S):
                    sid = str(st_id_at[si])
                    if include_shift_ids and sid not in include_shift_ids:
                        continue
                    if sid in exclude_shift_ids:
                        continue
                    a_vars = [x[(mi, di, si)] for mi in if_mis if (mi, di, si) in x]
                    b_vars = [x[(mi, di, si)] for mi in then_mis if (mi, di, si) in x]
                    if not a_vars or not b_vars:
                        continue
                    if kind == "ALWAYS_WITH":
                        la = len(a_vars)
                        # Gruppi disgiunti (es. due ruoli): senza nessuno del «then» si limita il «if».
                        disjoint_groups = not (set(if_mis) & set(then_mis))
                        sb = sum(b_vars)
                        if is_hard_co:
                            if disjoint_groups:
                                no_b = model.NewBoolVar(f"aw_nob_{aw_relax_idx}")
                                aw_relax_idx += 1
                                model.Add(sb >= 1).OnlyEnforceIf(no_b.Not())
                                model.Add(sb == 0).OnlyEnforceIf(no_b)
                                model.Add(sum(a_vars) == 0).OnlyEnforceIf(no_b)
                                model.Add(sum(a_vars) <= la * sb).OnlyEnforceIf(no_b.Not())
                            else:
                                model.Add(sum(a_vars) <= la * sb)
                        else:
                            viol_aw = model.NewBoolVar(f"aw_viol_{aw_relax_idx}")
                            aw_relax_idx += 1
                            if disjoint_groups:
                                no_b = model.NewBoolVar(f"aw_nob_{aw_relax_idx - 1}")
                                model.Add(sb >= 1).OnlyEnforceIf(no_b.Not())
                                model.Add(sb == 0).OnlyEnforceIf(no_b)
                                model.Add(sum(a_vars) <= 1 + la * viol_aw).OnlyEnforceIf(no_b)
                                model.Add(sum(a_vars) <= la * sb + la * viol_aw).OnlyEnforceIf(no_b.Not())
                            else:
                                model.Add(sum(a_vars) <= la * sb + la * viol_aw)
                            obj_terms.append(W_ALWAYS_WITH_VIOL * viol_aw)
                            sn = str(shift_types[si].get("name") or st_id_at[si])
                            rlabel = str(rr.get("name") or "").strip() or str(rr.get("id") or "co-presenza")
                            always_with_slacks.append((viol_aw, dte, sn, rlabel, sid))
                    else:  # NEVER_WITH
                        paired = False
                        if is_hard_co:
                            for mi_a in if_mis:
                                if deve_day[mi_a][di]:
                                    continue
                                if (mi_a, di, si) not in x:
                                    continue
                                av = x[(mi_a, di, si)]
                                for mi_b in then_mis:
                                    if deve_day[mi_b][di]:
                                        continue
                                    if (mi_b, di, si) not in x:
                                        continue
                                    bv = x[(mi_b, di, si)]
                                    model.Add(av + bv <= 1)
                        else:
                            viol_nev = model.NewBoolVar(f"nev_viol_{nev_relax_idx}")
                            nev_relax_idx += 1
                            for mi_a in if_mis:
                                if deve_day[mi_a][di]:
                                    continue
                                if (mi_a, di, si) not in x:
                                    continue
                                av = x[(mi_a, di, si)]
                                for mi_b in then_mis:
                                    if deve_day[mi_b][di]:
                                        continue
                                    if (mi_b, di, si) not in x:
                                        continue
                                    bv = x[(mi_b, di, si)]
                                    model.Add(av + bv <= 1 + 2 * viol_nev)
                                    paired = True
                            if paired:
                                obj_terms.append(W_NEVER_WITH_VIOL * viol_nev)
                                sn = str(shift_types[si].get("name") or st_id_at[si])
                                rlabel = str(rr.get("name") or "").strip() or str(rr.get("id") or "co-presenza")
                                never_with_slacks.append((viol_nev, dte, sn, rlabel, sid))
    for mi in range(M):
        for di in range(D):
            xs = [x[(mi, di, si)] for si in range(S) if (mi, di, si) in x]
            if not xs:
                continue
            if fixed_md[mi][di]:
                model.Add(sum(xs) == 0)
            else:
                daily_cap = max(1, int(req_shift_cnt[mi][di]))
                model.Add(sum(xs) <= daily_cap)

    for mi in range(M):
        m = members[mi]
        cap = m.get("maxShiftsMonth")
        if cap is not None and isinstance(cap, (int, float)):
            c = int(cap)
            xs = [x[k] for k in x if k[0] == mi]
            viol = model.NewIntVar(0, big, f"capm_{mi}")
            if xs:
                model.Add(sum(xs) + fixed_tot[mi] <= c + viol)
            else:
                model.Add(fixed_tot[mi] <= c + viol)
            w_cap_m = W_EXTRA_OVER if extra_mi[mi] else W_CAP_M
            obj_terms.append(w_cap_m * viol)

        cap_n = m.get("maxNightsMonth")
        if cap_n is not None and isinstance(cap_n, (int, float)):
            terms = [x[k] for k in x if k[0] == mi and bool(shift_types[k[2]].get("isNight"))]
            viol = model.NewIntVar(0, big, f"capn_{mi}")
            if terms:
                model.Add(sum(terms) + fixed_nights[mi] <= int(cap_n) + viol)
            else:
                model.Add(fixed_nights[mi] <= int(cap_n) + viol)
            obj_terms.append(W_CAP_N * viol)

        cap_sa = m.get("maxSaturdaysMonth")
        if cap_sa is not None and isinstance(cap_sa, (int, float)):
            terms = [x[k] for k in x if k[0] == mi and js_utcdow_from_iso(dates[k[1]]) == 6]
            viol = model.NewIntVar(0, big, f"capsa_{mi}")
            if terms:
                model.Add(sum(terms) + fixed_sats[mi] <= int(cap_sa) + viol)
            else:
                model.Add(fixed_sats[mi] <= int(cap_sa) + viol)
            obj_terms.append(W_CAP_DOW * viol)

        cap_we = m.get("maxWeekendDaysMonth")
        if cap_we is not None and isinstance(cap_we, (int, float)):
            terms = []
            for k in x:
                if k[0] != mi:
                    continue
                di = k[1]
                si = k[2]
                dte = dates[di]
                dow = js_utcdow_from_iso(dte)
                st = shift_types[si]
                if dow in (0, 6) or (bool(st.get("countsAsWeekend")) and dow in (5, 6, 0)):
                    terms.append(x[k])
            viol = model.NewIntVar(0, big, f"capwe_{mi}")
            if terms:
                model.Add(sum(terms) + fixed_we[mi] <= int(cap_we) + viol)
            else:
                model.Add(fixed_we[mi] <= int(cap_we) + viol)
            obj_terms.append(W_CAP_WE * viol)

    hw: list[list[cp_model.IntVar]] = [[model.NewBoolVar(f"hw_{mi}_{di}") for di in range(D)] for mi in range(M)]
    for mi in range(M):
        for di in range(D):
            xs = [x[(mi, di, si)] for si in range(S) if (mi, di, si) in x]
            if fixed_md[mi][di]:
                model.Add(hw[mi][di] == 1)
                if xs:
                    model.Add(sum(xs) == 0)
            else:
                if not xs:
                    model.Add(hw[mi][di] == 0)
                else:
                    sxs = sum(xs)
                    model.Add(sxs >= 1).OnlyEnforceIf(hw[mi][di])
                    model.Add(sxs == 0).OnlyEnforceIf(hw[mi][di].Not())

    for mi in range(M):
        cap_su = members[mi].get("maxSundaysMonth")
        if cap_su is not None and isinstance(cap_su, (int, float)):
            festive_di = [di for di in range(D) if counts_as_festivo_day(dates[di])]
            viol = model.NewIntVar(0, big, f"capsu_{mi}")
            if festive_di:
                model.Add(sum(hw[mi][di] for di in festive_di) <= int(cap_su) + viol)
            else:
                model.Add(fixed_festive_days[mi] <= int(cap_su) + viol)
            obj_terms.append(W_CAP_DOW * viol)

    for mi in range(M):
        m = members[mi]
        mid_cal = str(members[mi]["id"])
        for dte_raw in m.get("requiredDates") or []:
            dte = str(dte_raw)
            if dte not in dates:
                continue
            di = dates.index(dte)
            if fixed_md[mi][di]:
                continue
            xs_day = [x[(mi, di, si)] for si in range(S) if (mi, di, si) in x]
            if xs_day:
                model.Add(hw[mi][di] == 1)

        for req in m.get("requiredShifts") or []:
            if not isinstance(req, dict):
                continue
            dte = str(req.get("date", ""))
            sid = str(req.get("shiftTypeId", ""))
            if dte not in dates or sid not in st_by_id:
                continue
            di = dates.index(dte)
            si_match = next((i for i, st in enumerate(shift_types) if str(st["id"]) == sid), None)
            if si_match is None:
                continue
            ok_fixed = any(
                str(fa.get("memberId", "")) == mid_cal
                and str(fa.get("date", "")) == dte
                and str(fa.get("shiftTypeId", "")) == sid
                for fa in fixed
            )
            if ok_fixed:
                continue
            model.Add(x[(mi, di, si_match)] == 1)

    # Consecutivi: contano solo i giorni non-DEVE in ogni finestra (le sequenze di obblighi a mano non
    # consumano il tetto). Riposo dopo notte: non si impone su un giorno DEVE; sul giorno successivo sì.
    for mi in range(M):
        k_max = int(members[mi].get("maxConsecutiveDays") or 6)
        if k_max < 1:
            k_max = 1
        win = k_max + 1
        if D >= win:
            for start in range(0, D - win + 1):
                flex_js = [start + j for j in range(win) if not deve_day[mi][start + j]]
                if not flex_js:
                    continue
                model.Add(sum(hw[mi][j] for j in flex_js) <= k_max)

    if rest_after_night:
        # Regola generale calendario: dopo notte → riposo.
        # Eccezione: se quel giorno ha un DEVE del periodo, il DEVE vince (emergenza/forzatura).
        night_si = {si for si, st in enumerate(shift_types) if bool(st.get("isNight"))}
        rest_days = max(1, min(int(rest_days_after_night), 3))
        for mi in range(M):
            for di in range(1, D):
                np = model.NewBoolVar(f"npn_{mi}_{di}")
                prev_fix = fixed_night_md[mi][di - 1]
                pn_vars = [x[(mi, di - 1, si)] for si in night_si if (mi, di - 1, si) in x]
                if prev_fix:
                    model.Add(np == 1)
                elif not pn_vars:
                    model.Add(np == 0)
                else:
                    model.Add(np == sum(pn_vars))
                if not deve_day[mi][di]:
                    model.AddImplication(np, hw[mi][di].Not())
                if rest_days >= 2 and di + 1 < D and not deve_day[mi][di + 1]:
                    model.AddImplication(np, hw[mi][di + 1].Not())

    # Day-of-week rules: se lavora il giorno X → fa/non fa il giorno Y
    # Per DAY_IMPLIES_DAY il lato FROM usa solo turni diurni (non notturni) per evitare
    # il conflitto con rest_after_night: es. sabato-notte → riposo domenica contraddirebbe
    # l'implicazione sabato→domenica. Chi fa notte attraversa già il giorno dopo per natura.
    night_si_set = {si for si, st in enumerate(shift_types) if bool(st.get("isNight"))}
    day_si_set = {si for si in range(S) if si not in night_si_set}
    stid_to_si = {str(st["id"]): si for si, st in enumerate(shift_types)}

    dow_viol_idx = 0
    dow_rule_slacks: list[tuple[cp_model.IntVar, dict[str, Any]]] = []

    for rule in dow_rules:
        from_dow = int(rule.get("fromDow", -1))
        to_dow = int(rule.get("toDow", -1))
        rk = str(rule.get("kind", ""))
        rule_weight = str(rule.get("weight", "HARD")).upper()
        is_soft_dow = rule_weight == "SOFT"
        rule_name_snap = str(rule.get("name") or "").strip()

        def dow_meta(mi_i: int, date_a: str, date_b: str) -> dict[str, Any]:
            out: dict[str, Any] = {
                "ruleKind": rk,
                "fromDate": date_a,
                "toDate": date_b,
                "memberId": mem_id_at[mi_i],
                "memberLabel": _member_label(mi_i),
            }
            if rule_name_snap:
                out["ruleName"] = rule_name_snap
            return out
        from_shift_type_id = str(rule.get("fromShiftTypeId", "") or "")
        to_shift_type_id = str(rule.get("toShiftTypeId", "") or "")
        from_si = stid_to_si.get(from_shift_type_id) if from_shift_type_id else None
        to_si = stid_to_si.get(to_shift_type_id) if to_shift_type_id else None
        if from_dow < 0 or to_dow < 0 or from_dow == to_dow:
            continue
        diff = (to_dow - from_dow) % 7
        for mi in range(M):
            for di in range(D):
                if js_utcdow_from_iso(dates[di]) != from_dow:
                    continue
                dte_from = dates[di]
                dj = di + diff
                if dj >= D:
                    continue
                if js_utcdow_from_iso(dates[dj]) != to_dow:
                    continue
                if rk == "DAY_IMPLIES_DAY" and deve_day[mi][dj]:
                    continue
                if rk == "DAY_EXCLUDES_DAY" and (deve_day[mi][di] or deve_day[mi][dj]):
                    continue
                if rk == "DAY_IMPLIES_DAY":
                    if from_si is not None:
                        if (mi, di, from_si) not in x:
                            continue
                        trigger = x[(mi, di, from_si)]
                    else:
                        day_xs = [x[(mi, di, si)] for si in day_si_set if (mi, di, si) in x]
                        if not day_xs:
                            continue
                        trigger = model.NewBoolVar(f"dow_day_{mi}_{di}")
                        model.Add(sum(day_xs) >= 1).OnlyEnforceIf(trigger)
                        model.Add(sum(day_xs) == 0).OnlyEnforceIf(trigger.Not())
                    if is_soft_dow:
                        if to_si is not None:
                            if (mi, dj, to_si) not in x:
                                continue
                            viol_d = model.NewBoolVar(f"dow_v_{dow_viol_idx}")
                            dow_viol_idx += 1
                            model.AddBoolOr([trigger.Not(), x[(mi, dj, to_si)], viol_d])
                        else:
                            # Guard: se il membro non può lavorare dj, salta per evitare falsi alert.
                            has_to_slots_s = any((mi, dj, si_) in x for si_ in range(S)) or fixed_md[mi][dj]
                            if not has_to_slots_s:
                                continue
                            viol_d = model.NewBoolVar(f"dow_v_{dow_viol_idx}")
                            dow_viol_idx += 1
                            model.AddBoolOr([trigger.Not(), hw[mi][dj], viol_d])
                        obj_terms.append(W_DOW_RULE_VIOL * viol_d)
                        dow_rule_slacks.append((viol_d, dow_meta(mi, dte_from, dates[dj])))
                    else:
                        if to_si is not None:
                            if (mi, dj, to_si) not in x:
                                continue
                            model.AddImplication(trigger, x[(mi, dj, to_si)])
                        else:
                            # Guard: se il membro non può lavorare dj (nessuno slot), saltare il vincolo
                            # per evitare che l'implicazione blocchi anche il giorno-origine (di).
                            has_to_slots = any((mi, dj, si_) in x for si_ in range(S)) or fixed_md[mi][dj]
                            if not has_to_slots:
                                continue
                            model.AddImplication(trigger, hw[mi][dj])
                elif rk == "DAY_EXCLUDES_DAY":
                    if is_soft_dow:
                        if from_si is not None and to_si is not None:
                            if (mi, di, from_si) not in x or (mi, dj, to_si) not in x:
                                continue
                            viol_d = model.NewBoolVar(f"dow_v_{dow_viol_idx}")
                            dow_viol_idx += 1
                            model.Add(x[(mi, di, from_si)] + x[(mi, dj, to_si)] <= 1 + 2 * viol_d)
                        elif from_si is not None:
                            if (mi, di, from_si) not in x:
                                continue
                            viol_d = model.NewBoolVar(f"dow_v_{dow_viol_idx}")
                            dow_viol_idx += 1
                            model.AddBoolOr([x[(mi, di, from_si)].Not(), hw[mi][dj].Not(), viol_d])
                        elif to_si is not None:
                            if (mi, dj, to_si) not in x:
                                continue
                            viol_d = model.NewBoolVar(f"dow_v_{dow_viol_idx}")
                            dow_viol_idx += 1
                            model.AddBoolOr([hw[mi][di].Not(), x[(mi, dj, to_si)].Not(), viol_d])
                        else:
                            viol_d = model.NewBoolVar(f"dow_v_{dow_viol_idx}")
                            dow_viol_idx += 1
                            model.AddBoolOr([hw[mi][di].Not(), hw[mi][dj].Not(), viol_d])
                        obj_terms.append(W_DOW_RULE_VIOL * viol_d)
                        dow_rule_slacks.append((viol_d, dow_meta(mi, dte_from, dates[dj])))
                    else:
                        if from_si is not None and to_si is not None:
                            if (mi, di, from_si) not in x or (mi, dj, to_si) not in x:
                                continue
                            model.Add(x[(mi, di, from_si)] + x[(mi, dj, to_si)] <= 1)
                        elif from_si is not None:
                            if (mi, di, from_si) not in x:
                                continue
                            model.AddImplication(x[(mi, di, from_si)], hw[mi][dj].Not())
                        elif to_si is not None:
                            if (mi, dj, to_si) not in x:
                                continue
                            model.AddImplication(hw[mi][di], x[(mi, dj, to_si)].Not())
                        else:
                            model.AddBoolOr([hw[mi][di].Not(), hw[mi][dj].Not()])

    rng_seed = problem.get("randomSeed")
    if isinstance(rng_seed, int):
        rng = random.Random(rng_seed % (2**32))
    elif isinstance(rng_seed, float) and rng_seed == rng_seed:
        rng = random.Random(int(rng_seed) % (2**32))
    else:
        rng = random.Random((hash(str(schedule_id)) & 0xFFFFFFFF) or 42)

    W_SOFT = 50
    RAND_W = 6
    # Incentivo a riempire fasce con composizione ruoli hard (stesso ordine di priorità della copertura).
    W_FILL_ROLE = 150_000

    for (mi, di, si), var in x.items():
        sp = soft_penalty(mi, di, si)
        if sp:
            obj_terms.append(W_SOFT * sp * var)
        if extra_mi[mi]:
            obj_terms.append(-W_EXTRA_SLOT * var)
        if bool(shift_types[si].get("roleCompositionHard")):
            obj_terms.append(-W_FILL_ROLE * var)
        coef = rng.randint(0, RAND_W)
        if coef:
            obj_terms.append(coef * var)

    upper_bound = D * S + (max(fixed_tot) if fixed_tot else 0)
    tot_vars: list[cp_model.IntVar] = []
    for mi in range(M):
        t_mi = model.NewIntVar(0, upper_bound, f"tot_shifts_{mi}")
        terms = [x[k] for k in x if k[0] == mi]
        if terms:
            model.Add(t_mi == sum(terms) + fixed_tot[mi])
        else:
            model.Add(t_mi == fixed_tot[mi])
        tot_vars.append(t_mi)

    normal_indices = [mi for mi in range(M) if not extra_mi[mi]]
    if len(normal_indices) >= 2:
        normal_tot = [tot_vars[mi] for mi in normal_indices]
        max_shifts = model.NewIntVar(0, upper_bound, "max_shifts_bal")
        min_shifts = model.NewIntVar(0, upper_bound, "min_shifts_bal")
        model.AddMaxEquality(max_shifts, normal_tot)
        model.AddMinEquality(min_shifts, normal_tot)
        spread = model.NewIntVar(0, upper_bound, "spread_bal")
        model.Add(spread == max_shifts - min_shifts)
        W_SPREAD = 400
        obj_terms.append(W_SPREAD * spread)

    for mi in range(M):
        if not extra_mi[mi]:
            continue
        cap = members[mi].get("maxShiftsMonth")
        if cap is None or not isinstance(cap, (int, float)):
            continue
        c = int(cap)
        if c <= fixed_tot[mi]:
            continue
        under = model.NewIntVar(0, c, f"extra_under_{mi}")
        model.Add(under >= c - tot_vars[mi])
        obj_terms.append(W_EXTRA_UNDER * under)

    if S >= 2:
        W_SHIFT_MIX = 180
        for mi in range(M):
            type_totals: list[cp_model.IntVar] = []
            for si in range(S):
                terms_st = [x[(mi, di, si)] for di in range(D) if (mi, di, si) in x]
                # Includi solo shift types dove il membro ha almeno una cella eligibile o un fisso:
                # esclude i tipi bloccati (es. solo notti per chi non può fare diurni), evitando
                # che lo spread artificiale riduca i turni per lavoratori specializzati.
                if not terms_st and fixed_by_ms[mi][si] == 0:
                    continue
                c_st = model.NewIntVar(0, upper_bound, f"cnt_type_{mi}_{si}")
                if terms_st:
                    model.Add(c_st == sum(terms_st) + fixed_by_ms[mi][si])
                else:
                    model.Add(c_st == fixed_by_ms[mi][si])
                type_totals.append(c_st)
            if len(type_totals) < 2:
                continue  # nessuno spread significativo da ottimizzare
            mx_st = model.NewIntVar(0, upper_bound, f"max_type_{mi}")
            mn_st = model.NewIntVar(0, upper_bound, f"min_type_{mi}")
            model.AddMaxEquality(mx_st, type_totals)
            model.AddMinEquality(mn_st, type_totals)
            spread_st = model.NewIntVar(0, upper_bound, f"spread_type_{mi}")
            model.Add(spread_st == mx_st - mn_st)
            obj_terms.append(W_SHIFT_MIX * spread_st)

    model.Minimize(sum(obj_terms))

    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = max(3.0, float(time_limit_sec))
    # Ricerca parallela: usa fino al timeout per migliorare la soluzione (non si ferma al primo buco).
    solver.parameters.num_search_workers = 8

    status = solver.Solve(model)
    solve_meta = {
        "wallTimeSec": round(float(solver.WallTime()), 2),
        "cpStatus": solver.StatusName(status),
        "timeLimitSec": float(time_limit_sec),
    }

    if status == cp_model.INFEASIBLE:
        alerts_out: list[dict[str, Any]] = list(pre_alerts)
        # Solo conflitti utili: niente wall of text generico.
        concrete = [a for a in alerts_out if str(a.get("type") or "") not in ("", "INFEASIBLE_HINT")]
        if not concrete:
            pressure = _pressure_alerts_for_problem(problem)
            if pressure:
                alerts_out = pressure
            else:
                alerts_out = [
                    {
                        "type": "INFEASIBLE_HINT",
                        "message": (
                            "Piano impossibile con i vincoli attuali. "
                            "Controlla sulla griglia: troppi giorni rossi, DEVE incompatibili tra loro "
                            "(stessa persona su fasce che si sovrappongono), o minimi di copertura troppo alti."
                        ),
                    }
                ]
        else:
            alerts_out = concrete
        first = str((alerts_out[0] or {}).get("message") or "").strip()
        return {
            "status": "INFEASIBLE",
            "message": first
            if first
            else "Generazione impossibile: vedi i punti sotto (persona / giorno / regola).",
            "alerts": alerts_out,
        }
    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return {
            "status": "UNKNOWN",
            "message": f"Solver terminato senza soluzione (status={solver.StatusName(status)}).",
            "alerts": list(relaxation_preface or []) + list(pre_alerts),
        }

    alerts: list[dict[str, Any]] = list(relaxation_preface or []) + list(pre_alerts)

    for slack, n, dte, sn, st_id in cover_slacks:
        sv = int(solver.Value(slack))
        if sv > 0:
            alerts.append(
                {
                    "type": "COVERAGE_SHORTFALL",
                    "message": f"Copertura: mancano {sv} assegnazioni su {dte} · {sn} (minimo {n}; "
                    "completato il possibile).",
                    "date": dte,
                    "shiftTypeId": st_id,
                    "shiftTypeName": sn,
                }
            )

    for slack, n_need, dte, sn, st_id, role in role_slacks:
        sv = int(solver.Value(slack))
        if sv > 0:
            alerts.append(
                {
                    "type": "ROLE_COVERAGE_SHORTFALL",
                    "message": f"Composizione ruoli: mancano {sv} persone con ruolo «{role}» su {dte} · {sn}.",
                    "date": dte,
                    "shiftTypeId": st_id,
                    "shiftTypeName": sn,
                    "role": role,
                    "need": n_need,
                    "missing": sv,
                }
            )

    for viol_aw, dte, sn, rlabel, st_id in always_with_slacks:
        if int(solver.Value(viol_aw)) == 1:
            d_it = _fmt_date_it(dte)
            alerts.append(
                {
                    "type": "ALWAYS_WITH_RELAXED",
                    "message": (
                        f"Dove: {d_it}, fascia «{sn}». Regola «{rlabel}» (due gruppi es. due ruoli diversi che dovrebbero stare insieme): "
                        f"non c’era modo di coprire bene anche il secondo gruppo. "
                        f"Se i gruppi sono separati (nessuna persona in comune), il motore non assegna più di una persona solo dal primo gruppo "
                        f"senza il secondo: meglio un buco che «due volte lo stesso ruolo». Controlla quel giorno e quella fascia."
                    ),
                    "date": dte,
                    "shiftTypeId": st_id,
                    "shiftTypeName": sn,
                    "ruleLabel": rlabel,
                }
            )

    for viol_nev, dte, sn, rlabel, st_id in never_with_slacks:
        if int(solver.Value(viol_nev)) == 1:
            d_it = _fmt_date_it(dte)
            alerts.append(
                {
                    "type": "NEVER_WITH_RELAXED",
                    "message": (
                        f"Dove: {d_it}, fascia «{sn}». Regola «{rlabel}» (due gruppi non devono mai stare insieme su questo turno): "
                        f"per chiudere il mese il motore ha accettato un’eccezione, quindi su quello slot possono risultare assegnati "
                        f"anche persone che in teoria andrebbero separate. Verifica a mano."
                    ),
                    "date": dte,
                    "shiftTypeId": st_id,
                    "shiftTypeName": sn,
                    "ruleLabel": rlabel,
                }
            )

    for viol_d, meta in dow_rule_slacks:
        if int(solver.Value(viol_d)) == 1:
            msg = _dow_relaxed_plain_message(meta)
            row: dict[str, Any] = {
                "type": "DOW_RULE_RELAXED",
                "message": msg,
                "ruleKind": meta.get("ruleKind"),
                "fromDate": meta.get("fromDate"),
                "toDate": meta.get("toDate"),
                "memberId": meta.get("memberId"),
                "memberLabel": meta.get("memberLabel"),
            }
            if meta.get("ruleName") is not None:
                row["ruleName"] = meta.get("ruleName")
            alerts.append(row)

    new_assign_count = [0] * M
    new_nights = [0] * M
    new_sats = [0] * M
    new_we = [0] * M
    for k, var in x.items():
        if int(solver.Value(var)) != 1:
            continue
        mi, di, si = k
        new_assign_count[mi] += 1
        dte = dates[di]
        dow = js_utcdow_from_iso(dte)
        st = shift_types[si]
        if bool(st.get("isNight")):
            new_nights[mi] += 1
        if dow == 6:
            new_sats[mi] += 1
        if dow in (0, 6) or (bool(st.get("countsAsWeekend")) and dow in (5, 6, 0)):
            new_we[mi] += 1

    new_festive_days = [0] * M
    for mi in range(M):
        for di in range(D):
            if not counts_as_festivo_day(dates[di]):
                continue
            if int(solver.Value(hw[mi][di])) == 1:
                new_festive_days[mi] += 1

    for mi in range(M):
        m = members[mi]
        cap = m.get("maxShiftsMonth")
        if cap is not None and isinstance(cap, (int, float)):
            c = int(cap)
            tot = new_assign_count[mi] + fixed_tot[mi]
            if tot > c:
                lbl = _member_label(mi)
                if extra_mi[mi]:
                    alerts.append(
                        {
                            "type": "EXTRA_AVAIL_OVER_CAP",
                            "message": (
                                f"{lbl}: extra disponibilità — {tot} turni nel periodo "
                                f"(tetto {c}, +{tot - c} per coprire buchi organici)."
                            ),
                            "memberId": mem_id_at[mi],
                        }
                    )
                else:
                    alerts.append(
                        {
                            "type": "CONTRACT_CAP_MONTH",
                            "message": f"{lbl}: {tot} turni nel periodo (tetto {c}, superato di {tot - c}).",
                            "memberId": mem_id_at[mi],
                        }
                    )
            elif extra_mi[mi] and tot < c:
                lbl = _member_label(mi)
                alerts.append(
                    {
                        "type": "EXTRA_AVAIL_UNDER_CAP",
                        "message": (
                            f"{lbl}: extra disponibilità — {tot} turni nel periodo "
                            f"rispetto al tetto {c} (mancano {c - tot}; verifica vincoli o indisponibilità)."
                        ),
                        "memberId": mem_id_at[mi],
                    }
                )

        cap_n = m.get("maxNightsMonth")
        if cap_n is not None and isinstance(cap_n, (int, float)):
            cn = int(cap_n)
            totn = new_nights[mi] + fixed_nights[mi]
            if totn > cn:
                alerts.append(
                    {
                        "type": "CONTRACT_CAP_NIGHTS",
                        "message": f"{_member_label(mi)}: {totn} notti nel periodo (tetto {cn}).",
                        "memberId": mem_id_at[mi],
                    }
                )

        cap_sa = m.get("maxSaturdaysMonth")
        if cap_sa is not None and isinstance(cap_sa, (int, float)):
            csa = int(cap_sa)
            tsa = new_sats[mi] + fixed_sats[mi]
            if tsa > csa:
                alerts.append(
                    {
                        "type": "CONTRACT_CAP_SAT",
                        "message": f"{_member_label(mi)}: {tsa} sabati lavorati (tetto {csa}).",
                        "memberId": mem_id_at[mi],
                    }
                )

        cap_su = m.get("maxSundaysMonth")
        if cap_su is not None and isinstance(cap_su, (int, float)):
            csu = int(cap_su)
            tf = new_festive_days[mi]
            if tf > csu:
                alerts.append(
                    {
                        "type": "CONTRACT_CAP_SUN",
                        "message": f"{_member_label(mi)}: {tf} festivi lavorati (tetto {csu}).",
                        "memberId": mem_id_at[mi],
                    }
                )

        cap_we = m.get("maxWeekendDaysMonth")
        if cap_we is not None and isinstance(cap_we, (int, float)):
            cwe = int(cap_we)
            twe = new_we[mi] + fixed_we[mi]
            if twe > cwe:
                alerts.append(
                    {
                        "type": "CONTRACT_CAP_WEEKEND",
                        "message": f"{_member_label(mi)}: {twe} giorni weekend lavorati (tetto {cwe}).",
                        "memberId": mem_id_at[mi],
                    }
                )

    for mi in range(M):
        for dte_raw in members[mi].get("requiredDates") or []:
            dte = str(dte_raw)
            if dte not in dates:
                continue
            di = dates.index(dte)
            if int(solver.Value(hw[mi][di])) == 0:
                alerts.append(
                    {
                        "type": "REQ_DATE_MISS",
                        "message": f"{_member_label(mi)}: obbligo di lavorare il {dte} non rispettato nel piano generato.",
                        "memberId": mem_id_at[mi],
                        "date": dte,
                    }
                )

        for req in members[mi].get("requiredShifts") or []:
            if not isinstance(req, dict):
                continue
            dte = str(req.get("date", ""))
            sid = str(req.get("shiftTypeId", ""))
            if dte not in dates or sid not in st_by_id:
                continue
            di = dates.index(dte)
            si_match = next((i for i, st in enumerate(shift_types) if str(st["id"]) == sid), None)
            if si_match is None:
                continue
            if (mi, di, si_match) in x and int(solver.Value(x[(mi, di, si_match)])) == 0:
                alerts.append(
                    {
                        "type": "REQ_SHIFT_MISS",
                        "message": f"{_member_label(mi)}: obbligo turno «{st_by_id[sid].get('name') or sid}» il {dte} "
                        "non assegnato nel piano.",
                        "memberId": mem_id_at[mi],
                        "date": dte,
                        "shiftTypeId": sid,
                    }
                )

    for (mi, di, si), var in x.items():
        if int(solver.Value(var)) == 1:
            assignments_out.append(
                {
                    "memberId": mem_id_at[mi],
                    "shiftTypeId": st_id_at[si],
                    "date": dates[di],
                }
            )

    st_name = "OPTIMAL" if status == cp_model.OPTIMAL else "FEASIBLE"
    cal = _calendar_out(schedule_id or str(problem.get("scheduleId", "")), assignments_out, st_name)
    summary = (
        f"Piano calcolato con possibili compromessi ({len(alerts)} avvisi)."
        if alerts
        else "Piano calcolato senza compromessi sui vincoli pesati."
    )
    return {
        "status": st_name,
        "calendar": cal,
        "assignments": assignments_out,
        "alerts": alerts,
        "message": summary,
        "solveMeta": solve_meta,
    }


def _calendar_out(schedule_id: str, assignments: list[dict[str, str]], solver_status: str) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "scheduleId": schedule_id,
        "assignments": assignments,
        "solverStatus": solver_status,
    }


def solve_scheduling_problem(payload: dict[str, Any]) -> dict[str, Any]:
    """Prima prova rigida; se INFEASIBLE, passate con tetti più alti, consecutivi e riposo post-notte.
    Co-presenza «insieme» è rilassabile nel target (fallback solo gruppo «if» + buco copertura). Indisponibilità sempre rispettate."""
    problem = payload.get("problem")
    schedule_id = str(payload.get("scheduleId", ""))
    if not problem or not isinstance(problem, dict):
        return {
            "status": "MODEL_INVALID",
            "message": "Payload mancante: richiesto { scheduleId, problem }.",
        }

    dates = problem.get("dates") or []
    if not dates:
        return {
            "status": "MODEL_INVALID",
            "message": "problem.dates vuoto.",
        }

    shift_types = problem.get("shiftTypes") or []
    members = problem.get("members") or []
    if len(members) == 0 or len(shift_types) == 0:
        return {"status": "MODEL_INVALID", "message": "Nessun membro o tipo turno."}

    base = copy.deepcopy(problem)

    attempts: list[tuple[str, list[dict[str, Any]], dict[str, Any]]] = [("BASE", [], {})]

    # Stesso incremento (+b) su ogni tetto mensile già definito per tutte le persone (es. 16→20 come 12→16 con +4).
    # Indisponibilità (generali + periodo + variazioni) restano sempre rigide: non si ignorano.
    cap_late = 12
    for b in (4, 8, cap_late):
        attempts.append(
            (
                f"RELAX_CAPS_PLUS_{b}",
                [
                    {
                        "type": "RELAXATION_APPLIED",
                        "message": (
                            "Con i tetti contrattuali attuali non risulta un piano fattibile. "
                            f"Aumentiamo in modo omogeneo di +{b} ogni tetto mensile già definito per ogni persona "
                            "(turni, notti, sabato, domenica, giorni weekend) — senza modificare indisponibilità — e ricalcoliamo."
                        ),
                    }
                ],
                {"members": _bump_contract_caps(base["members"], b)},
            )
        )

    attempts.append(
        (
            "RELAX_CAPS_PLUS_12_CONSEC_PLUS_2",
            [
                {
                    "type": "RELAXATION_APPLIED",
                    "message": (
                        "Estendiamo anche i giorni lavorativi consecutivi massimi (+2 per tutti), "
                        f"oltre a +{cap_late} su ogni tetto mensile già definito, per sbloccare sequenze troppo strette. "
                        "Indisponibilità invariate."
                    ),
                }
            ],
            {"members": _bump_consecutive(_bump_contract_caps(base["members"], cap_late), 2)},
        )
    )

    attempts.append(
        (
            "RELAX_NO_REST_AFTER_NIGHT",
            [
                {
                    "type": "RELAXATION_APPLIED",
                    "message": (
                        "Disattiviamo il riposo obbligatorio dopo notte in questa passata "
                        f"(con tetti +{cap_late} e consecutivi già ampliati). Indisponibilità invariate."
                    ),
                }
            ],
            {
                "members": _bump_consecutive(_bump_contract_caps(base["members"], cap_late), 2),
                "restAfterNight": False,
            },
        )
    )

    last_infeasible: dict[str, Any] | None = None
    last_unknown: dict[str, Any] | None = None

    for label, relax_msgs, patch in attempts:
        trial = copy.deepcopy(base)
        if "members" in patch:
            trial["members"] = patch["members"]
        if "restAfterNight" in patch:
            trial["restAfterNight"] = patch["restAfterNight"]
        # Rispetta timeout client (~120s): passate brevi tranne la base più lunga.
        if label == "BASE":
            tl = 75.0
        else:
            tl = 7.0

        res = _single_cp_solve(
            trial,
            schedule_id,
            relaxation_preface=relax_msgs if relax_msgs else None,
            time_limit_sec=tl,
        )
        st = res.get("status")
        if st in ("OPTIMAL", "FEASIBLE"):
            meta = res.get("solveMeta")
            if isinstance(meta, dict):
                res["solveMeta"] = {**meta, "passLabel": label}
            else:
                res["solveMeta"] = {"passLabel": label}
            return res
        if st == "MODEL_INVALID":
            return res
        if st == "INFEASIBLE":
            last_infeasible = res
        elif st == "UNKNOWN":
            last_unknown = res

    if last_infeasible:
        al = [
            a
            for a in (last_infeasible.get("alerts") or [])
            if str(a.get("type") or "")
            not in ("INFEASIBLE_AFTER_RELAXATIONS", "RELAXATION_APPLIED", "INFEASIBLE_HINT")
        ]
        if not al:
            al = _pressure_alerts_for_problem(base) or list(last_infeasible.get("alerts") or [])
        first = str((al[0] or {}).get("message") or last_infeasible.get("message") or "").strip()
        return {
            **last_infeasible,
            "message": first
            if first
            else "Generazione impossibile anche dopo aver allentato tetti e riposi. Vedi i punti sotto.",
            "alerts": al[:20],
        }
    if last_unknown:
        return last_unknown
    return {
        "status": "INFEASIBLE",
        "message": "Impossibile generare anche applicando le regole extra progressive.",
        "alerts": [],
    }
