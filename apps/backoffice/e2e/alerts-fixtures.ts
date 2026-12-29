import type { components } from "@fastgo/contract";
import type { Call } from "./helpers";
import { ORD_1 } from "./dispatch-fixtures";

// RA7: a fake of GET /v1/alerts and PATCH /v1/alerts/{id} that keeps its alerts, typed on the contract. Fake names only.

export type StaffAlert = components["schemas"]["StaffAlert"];

/** The clock of the specs: a Friday afternoon in Tunis (RV-08). */
export const NOW = "2026-12-18T14:30:00Z";
export const DRIVER = { id: "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b2001", name: "Sami T." };
export const COLLEAGUE = { id: "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b3001", name: "Amira K." };
export const ME = { id: "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b3002", name: "Nadia B." };

let n = 0;
export const anAlert = (over: Partial<StaffAlert> = {}): StaffAlert => ({
  id: `00000000-0000-4000-9000-${String(++n).padStart(12, "0")}`,
  kind: "confirmationWaiting",
  rule: "R210",
  recipient_role: "agent",
  driver: null,
  order_id: ORD_1,
  tracking_number: "FG-7K4M-2QXP",
  created_at: "2026-12-18T13:05:00Z",
  state: "open",
  handled_at: null,
  handled_by: null,
  ...over,
});

export type AlertStore = {
  alerts: StaffAlert[];
  pageSize: number;
  /** PATCH answers this instead of doing it. */
  refuse: { status: number; body: unknown } | null;
  /** PATCH of this id answers this instead: a refusal, or a cut connection. */
  answers: Record<string, { status: number; body: unknown } | "abort">;
  /** PATCH of these ids is saved, then the answer is lost. */
  lost: Set<string>;
};

export function alertStore(alerts: StaffAlert[] = [], pageSize = 50) {
  const store: AlertStore = { alerts, pageSize, refuse: null, answers: {}, lost: new Set() };
  const handler = (call: Call) => {
    if (call.method === "GET" && call.path === "/v1/alerts") {
      const query = new URLSearchParams(call.search);
      const state = query.get("state");
      const kind = query.get("kind");
      const found = store.alerts
        .filter((a) => (!state || a.state === state) && (!kind || a.kind === kind))
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      const from = Number(query.get("cursor") ?? 0);
      const size = Number(query.get("limit") ?? store.pageSize);
      return {
        status: 200,
        body: {
          items: found.slice(from, from + size),
          next_cursor: from + size < found.length ? String(from + size) : null,
          open_count: store.alerts.filter((a) => a.state === "open").length,
        },
      };
    }
    const id = /^\/v1\/alerts\/([^/]+)$/.exec(call.path)?.[1];
    if (call.method === "PATCH" && id) {
      if (store.refuse) return store.refuse;
      if (store.answers[id]) return store.answers[id];
      const alert = store.alerts.find((a) => a.id === id);
      if (!alert) return { status: 404, body: {} };
      const handled = (call.body as { handled: boolean }).handled;
      Object.assign(alert, {
        state: handled ? "handled" : "open",
        handled_at: handled ? NOW : null,
        handled_by: handled ? ME : null,
      });
      if (store.lost.has(id)) return "abort" as const;
      return { status: 200, body: alert };
    }
    return undefined;
  };
  return { store, handler };
}
