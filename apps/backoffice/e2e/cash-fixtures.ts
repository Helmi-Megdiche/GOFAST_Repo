import type { components } from "@fastgo/contract";

// Fake cash sessions for the back-office e2e. Typed on the contract (a field that is missing or extra fails the typecheck). Fake names only.

type CashSession = components["schemas"]["CashSession"];

export const CASH_OPEN = "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01";
export const CASH_DECLARED = "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d02";
export const CASH_GAP = "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d03";
export const CASH_ESCALATED = "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d04";
export const CASH_CLOSED = "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d05";

export const cashSession = (
  over: Partial<CashSession> & { id: string; driver: CashSession["driver"] },
): CashSession => ({
  status: "open",
  opened_at: "2026-12-10T07:00:00Z",
  handover_due_at: "2026-12-11T17:00:00Z",
  late: false,
  expected: {
    total_millimes: 65000,
    b2b_millimes: 48500,
    b2c_millimes: 16500,
    cod_millimes: 48500,
    freight_millimes: 16500,
  },
  ceilings: null,
  declared_millimes: null,
  declared_at: null,
  counted_millimes: null,
  counted_at: null,
  counted_by: null,
  count_reason: null,
  gap_millimes: null,
  driver_confirmed_at: null,
  driver_agreed: null,
  driver_reason: null,
  driver_answer_due_at: null,
  settled_without_driver: false,
  resolution: null,
  escalation: null,
  receipts: [],
  ...over,
});

const driver = (n: number, name: string) => ({
  id: `7c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e0${n}`,
  name,
});
/** The id of the person who counted: the accountant of the same-actor test signs in as this person. */
export const COUNTER = { id: "acc-accountant", name: "Nadia B." };

export const ITEMS: CashSession[] = [
  cashSession({
    id: CASH_OPEN,
    driver: driver(1, "Karim T."),
    late: true,
    handover_due_at: "2026-12-09T17:00:00Z",
  }),
  cashSession({
    id: CASH_DECLARED,
    driver: driver(2, "Sami R."),
    status: "declared",
    declared_millimes: 65000,
    declared_at: "2026-12-10T15:00:00Z",
  }),
  cashSession({
    id: CASH_GAP,
    driver: driver(3, "Walid M."),
    status: "gapPending",
    declared_millimes: 65000,
    counted_millimes: 60000,
    counted_at: "2026-12-10T16:00:00Z",
    counted_by: COUNTER,
    count_reason: "Billet manquant",
    gap_millimes: -5000,
    driver_agreed: false,
    driver_reason: "Je conteste",
  }),
  cashSession({
    id: CASH_ESCALATED,
    driver: driver(4, "Hela K."),
    status: "escalated",
    counted_millimes: 70000,
    counted_by: { id: "acc-cashier", name: "Omar S." },
    gap_millimes: 5000,
    escalation: {
      decision: "unjustified",
      reason: "Aucun justificatif",
      by: { id: "acc-accountant", name: "Nadia B." },
      at: "2026-12-11T09:00:00Z",
    },
  }),
  cashSession({
    id: CASH_CLOSED,
    driver: driver(5, "Yosr L."),
    status: "closed",
    counted_millimes: 65000,
    counted_by: { id: "acc-cashier", name: "Omar S." },
    gap_millimes: 0,
  }),
];
