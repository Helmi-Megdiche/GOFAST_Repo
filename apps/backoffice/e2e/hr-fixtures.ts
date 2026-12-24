import type { components } from "@fastgo/contract";
import type { Call } from "./helpers";

// GES-06 (DR36, screen A26): a fake /v1 for the HR files, leave and clocking. Fake people only.

type Schemas = components["schemas"];
type StaffFile = Schemas["StaffFile"];
type Leave = Schemas["StaffLeave"];
type Shift = Schemas["StaffShift"];
type Reply = { status: number; body?: unknown } | "abort";

/** A Friday afternoon in Tunis (RV-08). */
export const HR_NOW = "2026-12-18T14:30:00Z";

const id = (n: number) => `5a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b${String(n).padStart(4, "0")}`;
export const F_NADIA = id(1);
export const F_SAMI = id(2);
export const F_HEDI = id(3);
export const F_NEW = id(9);
export const A_SAMI = id(102);
export const A_LINA = id(104);
export const S_OPEN = id(303);

const file = (over: Partial<StaffFile> & Pick<StaffFile, "id" | "full_name">): StaffFile => ({
  account: null,
  job: null,
  status: "employee",
  hired_on: "2025-03-03",
  left_on: null,
  present: true,
  ...over,
});

export const FILES: StaffFile[] = [
  file({
    id: F_HEDI,
    full_name: "Hedi Ancien",
    job: "Agent de tri",
    left_on: "2026-09-30",
    present: false,
  }),
  file({
    id: F_NADIA,
    full_name: "Nadia Exemple",
    job: "Agent de commandes",
    account: { id: id(101), name: "Nadia E.", role: "agent" },
  }),
  file({
    id: F_SAMI,
    full_name: "Sami Testeur",
    job: "Coursier",
    status: "independent",
    account: { id: A_SAMI, name: "Sami T.", role: "driver" },
    hired_on: "2026-01-12",
  }),
];

const ref = (f: StaffFile) => ({ id: f.id, name: f.full_name });
const leave = (n: number, over: Partial<Leave>): Leave => ({
  id: id(200 + n),
  staff: ref(FILES[1]!),
  kind: "paid",
  first_day: "2026-12-28",
  last_day: "2026-12-31",
  days: 4,
  note: null,
  status: "requested",
  created_at: "2026-12-15T09:00:00Z",
  decided_at: null,
  decided_by: null,
  ...over,
});
export const LEAVES: Leave[] = [
  leave(1, { note: "Mariage dans la famille" }),
  leave(2, {
    staff: ref(FILES[2]!),
    kind: "sick",
    first_day: "2026-12-07",
    last_day: "2026-12-08",
    days: 2,
    status: "approved",
    decided_at: "2026-12-07T08:00:00Z",
    decided_by: { id: id(105), name: "Rim RH" },
  }),
  leave(3, {
    staff: ref(FILES[2]!),
    kind: "unpaid",
    first_day: "2026-11-02",
    last_day: "2026-11-02",
    days: 1,
    status: "refused",
    decided_at: "2026-11-01T08:00:00Z",
    decided_by: { id: id(105), name: "Rim RH" },
  }),
];

const shift = (
  n: number,
  person: StaffFile,
  started_at: string,
  ended_at: string | null,
): Shift => ({
  id: id(300 + n),
  staff: ref(person),
  work_day: new Date(Date.parse(started_at) + 3_600_000).toISOString().slice(0, 10),
  started_at,
  ended_at,
  minutes: ended_at ? (Date.parse(ended_at) - Date.parse(started_at)) / 60_000 : null,
});
export const SHIFTS: Shift[] = [
  shift(3, FILES[2]!, "2026-12-18T07:00:00Z", null),
  // A night: 22 h 00 to 06 h 00 of Tunis, counted on the day it starts.
  shift(2, FILES[2]!, "2026-12-16T21:00:00Z", "2026-12-17T05:00:00Z"),
  shift(1, FILES[1]!, "2026-12-16T07:00:00Z", "2026-12-16T16:30:00Z"),
];
/** A clocking of November that nobody ended. */
export const FORGOTTEN: Shift = shift(4, FILES[1]!, "2026-11-20T07:00:00Z", null);
export const HOURS: Schemas["StaffHoursRow"][] = [
  { staff: ref(FILES[1]!), minutes: 9150, days: 19, open: 0 },
  { staff: ref(FILES[2]!), minutes: 480, days: 2, open: 1 },
];

export const errorReply = (
  status: number,
  code: string,
  fields: { name: string; reason: string }[] = [],
): Reply => ({
  status,
  body: { error: { code, message: "SERVER TEXT, never shown", fields, trace_id: "tr-e2e" } },
});

export function hrFake(
  options: {
    files?: StaffFile[];
    leaves?: Leave[];
    shifts?: Shift[];
    hours?: Schemas["StaffHoursRow"][];
    /** A reply to use instead of the fake's own, or undefined. */
    reply?: (call: Call) => Reply | undefined;
  } = {},
) {
  const state = {
    files: (options.files ?? FILES).map((f) => ({ ...f })),
    leaves: (options.leaves ?? LEAVES).map((l) => ({ ...l })),
    shifts: (options.shifts ?? SHIFTS).map((s) => ({ ...s })),
    hours: options.hours ?? HOURS,
    /** Every call of the HR routes. */
    calls: [] as { method: string; path: string; query: URLSearchParams; body: unknown }[],
  };
  const ok = (body: unknown, status = 200): Reply => ({ status, body });
  const page = <T>(items: T[]) => ok({ items, next_cursor: null });
  const handler = (call: Call): Reply | undefined => {
    if (!call.path.startsWith("/v1/staff-")) return undefined;
    if (call.path.startsWith("/v1/staff/")) return undefined;
    const query = new URLSearchParams(call.search);
    state.calls.push({ method: call.method, path: call.path, query, body: call.body });
    const own = options.reply?.(call);
    if (own) return own;
    const [, , route, key] = call.path.split("/");
    const body = call.body as Record<string, string>;
    const q = query.get("q")?.toLocaleLowerCase("fr");
    const person = query.get("staff_file_id");
    if (route === "staff-file-accounts")
      return ok({
        items: [{ id: A_LINA, name: "Lina Nouvelle", role: "driver" }].filter((a) =>
          a.name.toLocaleLowerCase("fr").includes(q ?? ""),
        ),
      });
    if (route === "staff-files" && key === undefined && call.method === "GET") {
      const present = query.get("present");
      return ok({
        items: state.files.filter(
          (f) =>
            (present === null || String(f.present) === present) &&
            (!q || f.full_name.toLocaleLowerCase("fr").includes(q)),
        ),
        next_cursor: null,
        leaves_requested: state.leaves.filter((l) => l.status === "requested").length,
      });
    }
    if (route === "staff-files" && call.method === "POST") {
      const created = file({ ...(body as object), id: F_NEW, full_name: body.full_name! });
      state.files.push(created);
      return ok(created, 201);
    }
    if (route === "staff-files") {
      const found = state.files.find((f) => f.id === key);
      if (!found) return errorReply(404, "NOT_FOUND");
      if (call.method === "PATCH") Object.assign(found, body);
      return ok(found);
    }
    if (route === "staff-leaves" && call.method === "GET") {
      const status = query.getAll("status");
      return page(
        state.leaves.filter(
          (l) =>
            (!person || l.staff.id === person) && (!status.length || status.includes(l.status)),
        ),
      );
    }
    if (route === "staff-leaves" && call.method === "POST") {
      const owner = state.files.find((f) => f.id === body.staff_file_id)!;
      const added = leave(9, { ...(body as object), staff: ref(owner) });
      state.leaves.unshift(added);
      return ok(added, 201);
    }
    if (route === "staff-leaves") {
      const found = state.leaves.find((l) => l.id === key)!;
      Object.assign(found, body, { decided_at: HR_NOW });
      return ok(found);
    }
    if (route === "staff-shifts" && call.method === "GET") {
      const open = query.get("open");
      return page(
        state.shifts.filter(
          (s) =>
            (!person || s.staff.id === person) &&
            s.work_day >= query.get("from")! &&
            s.work_day <= query.get("to")! &&
            (open === null || String(s.ended_at === null) === open),
        ),
      );
    }
    if (route === "staff-shifts" && call.method === "POST") {
      const owner = state.files.find((f) => f.id === body.staff_file_id)!;
      const added = shift(9, owner, body.started_at!, body.ended_at ?? null);
      state.shifts.unshift(added);
      return ok(added, 201);
    }
    if (route === "staff-shifts" && call.method === "PATCH") {
      const found = state.shifts.find((s) => s.id === key)!;
      Object.assign(found, body);
      found.minutes = (Date.parse(found.ended_at!) - Date.parse(found.started_at)) / 60_000;
      return ok(found);
    }
    if (route === "staff-shifts") {
      state.shifts = state.shifts.filter((s) => s.id !== key);
      return { status: 204 };
    }
    if (route === "staff-hours") return ok({ items: state.hours });
    return undefined;
  };
  return { state, handler };
}
