import type { components } from "@fastgo/contract";

// R706: fake weeks of the weekly control. Staff and driver names only, all fake.

export type WeeklyControl = components["schemas"]["WeeklyControl"];
type Check = components["schemas"]["WeeklyControlCheck"];

const DAY = 86_400_000;
const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

const NADIA = { id: "u-nadia", name: "Nadia B." };
const SAMI = { id: "u-sami", name: "Sami K." };
const HANA = { id: "u-hana", name: "Hana M." };
const LEILA = { id: "u-leila", name: "Leïla T." };
const WALID = { id: "u-walid", name: "Walid H." };

export const MARK: Check = { by: NADIA, at: "2026-12-22T10:00:00Z" };
export const OTHER_MARK: Check = {
  by: { id: "u-karim", name: "Karim Z." },
  at: "2026-12-22T08:15:00Z",
};

/** The 26 ended weeks before 22 December 2026: the last one and that of 30 November wait, that of 7 December is checked. */
export function recentWeeks(marks: Record<string, Check> = {}): WeeklyControl["recent_weeks"] {
  const items: Record<string, number> = { "2026-12-14": 6, "2026-12-07": 2, "2026-11-30": 4 };
  const checked: Record<string, Check> = { "2026-12-07": MARK, ...marks };
  return Array.from({ length: 26 }, (_, back) => {
    const week_start = addDays("2026-12-14", -7 * back);
    return { week_start, items: items[week_start] ?? 0, check: checked[week_start] ?? null };
  });
}

export const GAPS: WeeklyControl["cash_gaps"] = [
  {
    session_id: "cs-1",
    driver: { id: "d-ali", name: "Ali R." },
    counted_at: "2026-12-15T17:05:00Z",
    counted_by: HANA,
    expected_millimes: 1_510_000,
    counted_millimes: 1_495_000,
    gap_millimes: -15_000,
    count_reason: "Billet de 20 manquant, monnaie rendue en trop",
    driver_agreed: true,
    driver_confirmed_at: "2026-12-15T17:20:00Z",
    driver_reason: null,
    settled_without_driver: false,
    status: "closed",
    escalation: {
      decision: "unjustified",
      reason: "Aucune pièce fournie",
      by: SAMI,
      at: "2026-12-16T09:00:00Z",
    },
    resolution: {
      decision: "justified",
      reason: "Reçu retrouvé",
      by: NADIA,
      at: "2026-12-17T09:00:00Z",
    },
  },
  {
    session_id: "cs-2",
    driver: { id: "d-youssef", name: "Youssef A." },
    counted_at: "2026-12-18T16:40:00Z",
    counted_by: HANA,
    expected_millimes: 295_000,
    counted_millimes: 297_500,
    gap_millimes: 2_500,
    count_reason: "Pourboire mélangé à la remise",
    driver_agreed: true,
    driver_confirmed_at: "2026-12-18T16:50:00Z",
    driver_reason: null,
    settled_without_driver: false,
    status: "closed",
    escalation: null,
    resolution: {
      decision: "justified",
      reason: "Pourboire rendu au livreur",
      by: SAMI,
      at: "2026-12-19T09:00:00Z",
    },
  },
  // Counted as expected, disputed by the driver (R703).
  {
    session_id: "cs-3",
    driver: { id: "d-mehdi", name: "Mehdi S." },
    counted_at: "2026-12-19T17:00:00Z",
    counted_by: HANA,
    expected_millimes: 180_000,
    counted_millimes: 180_000,
    gap_millimes: 0,
    count_reason: null,
    driver_agreed: false,
    driver_confirmed_at: "2026-12-19T17:10:00Z",
    driver_reason: "J'ai remis 200 dinars, pas 180",
    settled_without_driver: false,
    status: "closed",
    escalation: null,
    resolution: {
      decision: "unjustified",
      reason: "Reçu signé de 180 dinars",
      by: NADIA,
      at: "2026-12-21T09:00:00Z",
    },
  },
];

/** The same week while two gaps still wait for a decision. */
export const OPEN_GAPS: WeeklyControl["cash_gaps"] = [
  GAPS[0]!,
  { ...GAPS[1]!, status: "gapPending", resolution: null },
  { ...GAPS[2]!, status: "gapPending", resolution: null },
];

export const CANCELED: WeeklyControl["canceled_payments"] = [
  {
    payment_id: "pay-1",
    invoice_id: "inv-41",
    invoice_number: "FAC-2026-0000041",
    amount_millimes: 1_638_000,
    method: "transfer",
    reference: "VIR-88231",
    paid_on: "2026-12-10",
    entered_by: SAMI,
    canceled_at: "2026-12-15T08:20:00Z",
    canceled_by: SAMI,
    cancel_reason: "Virement saisi deux fois",
  },
  {
    payment_id: "pay-2",
    invoice_id: "inv-57",
    invoice_number: "FAC-2026-0000057",
    amount_millimes: 48_500,
    method: "cash",
    reference: null,
    paid_on: "2026-12-16",
    entered_by: null,
    canceled_at: "2026-12-16T14:00:00Z",
    canceled_by: null,
    cancel_reason: "cashCorrected",
  },
];

export const CREDIT_NOTES: WeeklyControl["credit_notes"] = [
  {
    credit_note_id: "cn-1",
    number: "AV-2026-0000007",
    invoice_id: "inv-33",
    invoice_number: "FAC-2026-0000033",
    total_millimes: 120_500,
    reason: "Colis endommagé, remise accordée",
    // Customer service proposes, operations approves, the accountant issues (R803).
    proposed_by: LEILA,
    approved_by: WALID,
    issued_by: SAMI,
    issued_at: "2026-12-19T11:30:00Z",
  },
];

export function weeklyControl(week: string, over: Partial<WeeklyControl> = {}): WeeklyControl {
  return {
    week_start: week,
    week_end: addDays(week, 6),
    // 22 December 2026, 11 h 00 in Tunis: the week of 21 December is running.
    generated_at: "2026-12-22T10:00:00Z",
    ended: week < "2026-12-21",
    active_accountants: 1,
    required: true,
    check: null,
    cash_gaps: GAPS,
    canceled_payments: CANCELED,
    credit_notes: CREDIT_NOTES,
    recent_weeks: recentWeeks(),
    ...over,
  };
}

export const EMPTY: Partial<WeeklyControl> = {
  cash_gaps: [],
  canceled_payments: [],
  credit_notes: [],
};
