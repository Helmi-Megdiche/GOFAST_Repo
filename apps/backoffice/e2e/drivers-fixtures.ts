import type { components } from "@fastgo/contract";
import type { Call } from "./helpers";

// Fake drivers, zones and phones for the back-office e2e. Typed on the contract. Fake names and Tunisian-format fake phones only.

type DriverListItem = components["schemas"]["DriverListItem"];
type DriverProfile = components["schemas"]["DriverProfile"];
type Zone = components["schemas"]["ZoneStaff"];
type Device = components["schemas"]["Device"];
type DriverPerformance = components["schemas"]["DriverPerformance"];
type DriverCash = components["schemas"]["DriverCash"];
type DriverRating = components["schemas"]["DriverRating"];

/** The fixtures' today in Africa/Tunis: no real clock anywhere. */
export const TODAY = "2026-12-15";
const PAPERS = ["licence", "insurance", "inspection"] as const;
type Dates = Pick<DriverListItem, "licence_until" | "insurance_until" | "inspection_until">;

const daysLeft = (until: string) =>
  Math.round((Date.parse(until) - Date.parse(TODAY)) / 86_400_000);

/** `papers` and `renewals` as the API derives them from the dates (the screen never compares a date). */
export function paperStates(dates: Dates): Pick<DriverListItem, "papers" | "renewals"> {
  const stateOf = (v: string | null) =>
    v === null ? "missing" : daysLeft(v) < 0 ? "expired" : "ok";
  return {
    papers: {
      licence: stateOf(dates.licence_until),
      insurance: stateOf(dates.insurance_until),
      inspection: stateOf(dates.inspection_until),
    },
    renewals: PAPERS.flatMap((paper) => {
      const until = dates[`${paper}_until`];
      return until !== null && daysLeft(until) <= 30
        ? [{ paper, until, days_left: daysLeft(until) }]
        : [];
    }).sort((a, b) => a.days_left - b.days_left),
  };
}

/** A driver with these dates, papers and renewals to match. */
export const withDates = (d: DriverListItem, dates: Partial<Dates>): DriverListItem => {
  const next = { ...d, ...dates };
  return { ...next, ...paperStates(next) };
};

export const D_SAMI = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01";
export const D_NEW = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d02";
export const D_LATE = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d03";
export const Z_LAC = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e01";
export const Z_BARDO = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e02";
export const Z_OLD = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e03";
export const D_CREATED = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d04";
/** 25 Dec 2026, 11:00 in Tunis. */
export const REGISTRATION_UNTIL = "2026-12-25T10:00:00Z";
export const DEV_1 = "9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0f01";

export const ZONES: Zone[] = [
  {
    id: Z_BARDO,
    name: "Le Bardo",
    name_ar: "باردو",
    name_en: "Bardo",
    governorate: "Tunis",
    governorate_ar: "تونس",
    governorate_en: "Tunis",
    active: true,
  },
  {
    id: Z_LAC,
    name: "Les Berges du Lac",
    name_ar: "ضفاف البحيرة",
    name_en: "Lake Shores",
    governorate: "Tunis",
    governorate_ar: "تونس",
    governorate_en: "Tunis",
    active: true,
  },
  {
    id: Z_OLD,
    name: "Zone fermée",
    name_ar: "منطقة مغلقة",
    name_en: "Closed zone",
    governorate: "Ariana",
    governorate_ar: "أريانة",
    governorate_en: "Ariana",
    active: false,
  },
];

export const SAMI: DriverListItem = {
  driver_id: D_SAMI,
  name: "Sami T.",
  phone: "+21620123000",
  on_duty: true,
  last_seen_at: "2026-12-14T09:30:00Z",
  device_platform: "android",
  vehicle_kind: "moto",
  vehicle: { id: "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01", name: "Moto Sym", plate: "123 TU 4567" },
  zones: [Z_LAC, Z_OLD],
  licence_until: "2029-03-20",
  insurance_until: "2027-05-14",
  inspection_until: "2026-11-30",
  ...paperStates({
    licence_until: "2029-03-20",
    insurance_until: "2027-05-14",
    inspection_until: "2026-11-30",
  }),
  phone_registration_until: null,
  access_closed_at: null,
};
/** A driver never set up: no zone, no vehicle, no date. */
export const NEWBIE: DriverListItem = {
  driver_id: D_NEW,
  name: "Hana M.",
  phone: "+21650123456",
  on_duty: false,
  last_seen_at: null,
  device_platform: null,
  vehicle_kind: null,
  vehicle: null,
  zones: [],
  licence_until: null,
  insurance_until: null,
  inspection_until: null,
  ...paperStates({ licence_until: null, insurance_until: null, inspection_until: null }),
  phone_registration_until: null,
  access_closed_at: null,
};
export const READY: DriverListItem = {
  driver_id: D_LATE,
  name: "Youssef K.",
  phone: "+21698123456",
  on_duty: true,
  last_seen_at: "2026-12-15T07:00:00Z",
  device_platform: "ios",
  vehicle_kind: "voiture",
  vehicle: {
    id: "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c02",
    name: "Voiture Kangoo",
    plate: "215 TU 8730",
  },
  zones: [Z_BARDO],
  licence_until: "2028-06-01",
  insurance_until: "2027-01-10",
  inspection_until: "2027-02-10",
  ...paperStates({
    licence_until: "2028-06-01",
    insurance_until: "2027-01-10",
    inspection_until: "2027-02-10",
  }),
  phone_registration_until: null,
  access_closed_at: null,
};
export const DRIVERS = [SAMI, NEWBIE, READY];

/** 1 Dec 2026, 10:00 in Tunis. */
export const CLOSED_AT = "2026-12-01T09:00:00Z";
/** ZB3: a driver whose access was closed: off duty, no phone, no vehicle. */
export const GONE: DriverListItem = {
  ...SAMI,
  driver_id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d05",
  name: "Karim R.",
  phone: "+21622123456",
  on_duty: false,
  device_platform: null,
  vehicle: null,
  vehicle_kind: null,
  access_closed_at: CLOSED_AT,
};

export const profileOf = (d: DriverListItem): DriverProfile => ({
  driver_id: d.driver_id,
  zones: d.zones,
  licence_until: d.licence_until,
  vehicle: d.vehicle,
});

export const PERFORMANCE: DriverPerformance = {
  driver_id: D_SAMI,
  from: "2026-11-16",
  to: TODAY,
  missions: 214,
  succeeded: 208,
  deliveries_timed: 180,
  deliveries_on_time: 166,
  ratings: 12,
  stars_total: 58,
};

/** ESP-07: a customer with words and a comment (one very long word), then a recipient with stars only. */
export const LONG_WORD = "Merciiiiiiii".repeat(20);
export const RATINGS: DriverRating[] = [
  {
    id: "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1001",
    order_id: "8c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1101",
    tracking_number: "FG-7K4M-2QXP",
    rated_by: "customer",
    stars: 4,
    tags: ["fast", "courteous", "careful", "late"],
    comment: `Très bien.\n<b>Sonné deux fois</b> ${LONG_WORD}`,
    rated_at: "2026-12-14T09:30:00Z",
  },
  {
    id: "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1002",
    order_id: "8c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1102",
    tracking_number: "FG-3HNP-8WRT",
    rated_by: "recipient",
    stars: 1,
    tags: [],
    comment: "",
    rated_at: "2026-12-10T16:00:00Z",
  },
];
export const CASH: DriverCash = {
  driver_id: D_SAMI,
  ceilings: {
    b2b: { held_millimes: 180_000, ceiling_millimes: 500_000, state: "ok" },
    b2c: { held_millimes: 420_000, ceiling_millimes: 500_000, state: "warn" },
  },
  committed: { b2b_millimes: 60_000, b2c_millimes: 0 },
  /** 18:00 in Tunis. */
  handover_due_at: "2026-12-15T17:00:00Z",
  late: false,
  gaps: { sessions: 0, missing_millimes: 0, extra_millimes: 0 },
};

export const DEVICE: Device = {
  id: DEV_1,
  driver_id: D_SAMI,
  label: "Samsung A15",
  enrolled_at: "2026-11-20T08:00:00Z",
  last_seen_at: "2026-12-14T09:30:00Z",
};
export const OTHER_DEVICE: Device = {
  ...DEVICE,
  id: "9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0f02",
  driver_id: D_NEW,
  label: "Autre",
};

type Reply = { status: number; body?: unknown };
type Page = { items: unknown[]; next_cursor: string | null; renewals_total?: number };
const page = (items: unknown[], extra: Partial<Page> = {}): Reply => ({
  status: 200,
  body: { items, next_cursor: null, ...extra } as Page,
});

type Planning = components["schemas"]["DriverPlanningForStaff"];
type Shift = components["schemas"]["WeeklyShift"];

export const SHIFTS: Shift[] = [1, 2, 3, 4, 6].map((weekday) => ({
  weekday,
  start_time: weekday === 6 ? "09:00" : "08:00",
  end_time: weekday === 6 ? "13:00" : "17:00",
  zone_ids: weekday === 6 ? [] : weekday === 1 ? [Z_LAC, Z_OLD] : [Z_LAC],
}));

/** The 14 days from TODAY (a Tuesday): one the driver cannot work, one with a round, the rest as the week says. */
export const planningOf = (driver_id: string, shifts: Shift[] = SHIFTS): Planning => ({
  driver_id,
  shifts,
  days: Array.from({ length: 14 }, (_, i) => ({
    day: new Date(Date.parse(`${TODAY}T12:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10),
    state: i === 2 ? ("unavailable" as const) : ("working" as const),
    shift: null,
    unavailable: i === 2,
    rounds:
      i === 0
        ? [
            {
              id: "4a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01",
              name: "Lac matin",
              start_at: "2026-12-15T07:30:00Z",
              stop_count: 6,
            },
          ]
        : [],
  })),
});

/**
 * A stateful fake of the drivers routes. `patch` and `revoke` can be a list of replies given in turn (the last one repeats), so a test
 * can answer busy once and then succeed. PATCH applies to the profile when it answers 200.
 */
export function driversFake(
  options: {
    drivers?: DriverListItem[];
    zones?: Zone[] | Reply;
    devices?: Device[] | Reply;
    patch?: Reply[];
    revoke?: Reply[];
    /** POST /v1/drivers and /v1/drivers/{id}/phone-registration: replies given in turn (the last one repeats); default is success. */
    create?: Reply[];
    register?: Reply[];
    /** GET /v1/drivers as a function of the query (a page per cursor). Default: every driver on one page. */
    list?: (query: URLSearchParams) => Reply;
    /** GET /v1/drivers/{id}/performance and /cash: replies given in turn (the last one repeats); default is PERFORMANCE and CASH. */
    performance?: Reply[];
    cash?: Reply[];
    /** GET /v1/drivers/{id}/ratings: replies given in turn (the last one repeats); default is RATINGS. */
    ratings?: Reply[];
    /** GET /v1/drivers/{id}/planning: replies given in turn (the last one repeats); default is `planningOf` with the saved hours. */
    planning?: Reply[];
    /** PUT /v1/drivers/{id}/weekly-hours: replies given in turn (the last one repeats); default saves. */
    hours?: Reply[];
    /** ZB3: PATCH the name, DELETE the phone registration, POST close and reopen: replies in turn (the last one repeats); default does it. */
    rename?: Reply[];
    cancelRegistration?: Reply[];
    close?: Reply[];
    reopen?: Reply[];
    /** WA5: POST close-unreachable, as `close`. */
    closeUnreachable?: Reply[];
  } = {},
) {
  const drivers = (options.drivers ?? DRIVERS).map((d) => ({ ...d }));
  const devices = Array.isArray(options.devices) ? [...options.devices] : [DEVICE, OTHER_DEVICE];
  const state = {
    patches: [] as unknown[],
    revokes: [] as string[],
    creates: [] as unknown[],
    registrations: [] as unknown[],
    hours: [] as unknown[],
    shifts: SHIFTS,
    drivers,
    devices,
    /** ZB3: the writes on the end of a driver, as "METHOD path". */
    ends: [] as { call: string; body: unknown }[],
  };
  const turns = { rename: 0, cancelRegistration: 0, close: 0, reopen: 0, closeUnreachable: 0 };
  /** The scripted reply of a ZB3 write, or the write applied to the driver of the address. */
  const end = (
    kind: keyof typeof turns,
    call: Call,
    id: string,
    apply: (d: DriverListItem) => void,
  ): Reply => {
    state.ends.push({ call: `${call.method} ${call.path}`, body: call.body });
    const list = options[kind];
    const reply = list?.[Math.min(turns[kind]++, list.length - 1)];
    if (reply) return reply;
    const d = state.drivers.find((x) => x.driver_id === id)!;
    apply(d);
    return { status: 200, body: d };
  };
  let performanceN = 0;
  let cashN = 0;
  let ratingsN = 0;
  let planningN = 0;
  let hoursN = 0;
  let createN = 0;
  let registerN = 0;
  let patchN = 0;
  let revokeN = 0;
  const handler = (call: Call): Reply | undefined => {
    const ending = /^\/v1\/drivers\/([^/]+)\/(close|reopen|close-unreachable)$/.exec(call.path);
    const kind = ending?.[2] === "close-unreachable" ? "closeUnreachable" : ending?.[2];
    if (ending && call.method === "POST")
      return end(kind as "close" | "reopen" | "closeUnreachable", call, ending[1]!, (d) => {
        if (ending[2] === "reopen") {
          d.access_closed_at = null;
          return;
        }
        Object.assign(d, {
          access_closed_at: CLOSED_AT,
          on_duty: false,
          device_platform: null,
          vehicle: null,
          vehicle_kind: null,
          phone_registration_until: null,
        });
        state.devices = state.devices.filter((x) => x.driver_id !== d.driver_id);
      });
    const renaming = /^\/v1\/drivers\/([^/]+)$/.exec(call.path);
    if (renaming && call.method === "PATCH")
      return end("rename", call, renaming[1]!, (d) => {
        d.name = (call.body as { name: string }).name;
      });
    if (call.method === "POST" && call.path === "/v1/drivers") {
      state.creates.push(call.body);
      const reply = options.create?.[Math.min(createN++, options.create.length - 1)];
      if (reply) return reply;
      const sent = call.body as { name: string; phone: string };
      const created: DriverListItem = { ...NEWBIE, driver_id: D_CREATED, ...sent };
      state.drivers.push(created);
      return { status: 201, body: created };
    }
    const registration = /^\/v1\/drivers\/([^/]+)\/phone-registration$/.exec(call.path);
    if (registration && call.method === "DELETE")
      return end("cancelRegistration", call, registration[1]!, (d) => {
        d.phone_registration_until = null;
      });
    if (registration && call.method === "POST") {
      state.registrations.push(call.body);
      const reply = options.register?.[Math.min(registerN++, options.register.length - 1)];
      if (reply) return reply;
      const d = state.drivers.find((x) => x.driver_id === registration[1])!;
      d.phone = (call.body as { phone: string }).phone;
      d.phone_registration_until = REGISTRATION_UNTIL;
      return { status: 200, body: d };
    }
    if (call.method === "GET" && call.path === "/v1/drivers")
      return options.list
        ? options.list(new URLSearchParams(call.search))
        : page(
            state.drivers.filter(
              (d) =>
                (d.access_closed_at !== null) ===
                (new URLSearchParams(call.search).get("closed") === "true"),
            ),
            {
              renewals_total: state.drivers.reduce((n, d) => n + d.renewals.length, 0),
            },
          );
    const planning = /^\/v1\/drivers\/([^/]+)\/(planning|weekly-hours)$/.exec(call.path);
    if (planning && planning[2] === "planning" && call.method === "GET")
      return (
        options.planning?.[Math.min(planningN++, options.planning.length - 1)] ?? {
          status: 200,
          body: planningOf(planning[1]!, state.shifts),
        }
      );
    if (planning && planning[2] === "weekly-hours" && call.method === "PUT") {
      state.hours.push(call.body);
      const reply = options.hours?.[Math.min(hoursN++, options.hours.length - 1)];
      if (reply) return reply;
      state.shifts = (call.body as { shifts: Shift[] }).shifts;
      return { status: 200, body: planningOf(planning[1]!, state.shifts) };
    }
    const own = /^\/v1\/drivers\/([^/]+)\/(performance|cash|ratings)$/.exec(call.path);
    if (own && call.method === "GET") {
      const id = own[1]!;
      if (own[2] === "performance")
        return (
          options.performance?.[Math.min(performanceN++, options.performance.length - 1)] ?? {
            status: 200,
            body: { ...PERFORMANCE, driver_id: id },
          }
        );
      if (own[2] === "ratings")
        return (
          options.ratings?.[Math.min(ratingsN++, options.ratings.length - 1)] ?? {
            status: 200,
            body: { items: RATINGS },
          }
        );
      return (
        options.cash?.[Math.min(cashN++, options.cash.length - 1)] ?? {
          status: 200,
          body: { ...CASH, driver_id: id },
        }
      );
    }
    const one = /^\/v1\/drivers\/([^/]+)$/.exec(call.path);
    if (one && call.method === "GET") {
      const d = state.drivers.find((x) => x.driver_id === one[1]);
      return d
        ? { status: 200, body: d }
        : {
            status: 404,
            body: { error: { code: "NOT_FOUND", message: "", fields: [], trace_id: "t" } },
          };
    }
    const profile = /^\/v1\/drivers\/([^/]+)\/profile$/.exec(call.path);
    if (profile) {
      const d = state.drivers.find((x) => x.driver_id === profile[1]);
      if (!d)
        return {
          status: 404,
          body: { error: { code: "NOT_FOUND", message: "", fields: [], trace_id: "t" } },
        };
      if (call.method === "GET") return { status: 200, body: profileOf(d) };
      if (call.method === "PATCH") {
        state.patches.push(call.body);
        const reply = options.patch?.[Math.min(patchN++, options.patch.length - 1)];
        if (reply) {
          if (reply.status === 200)
            Object.assign(d, applyPatch(d, call.body as Record<string, unknown>));
          return reply.status === 200 && reply.body === undefined
            ? { status: 200, body: profileOf(d) }
            : reply;
        }
        Object.assign(d, applyPatch(d, call.body as Record<string, unknown>));
        return { status: 200, body: profileOf(d) };
      }
    }
    if (call.method === "GET" && call.path === "/v1/zones") {
      const z = options.zones ?? ZONES;
      return Array.isArray(z) ? page(z) : z;
    }
    if (call.method === "GET" && call.path === "/v1/devices") {
      if (!Array.isArray(options.devices) && options.devices !== undefined) return options.devices;
      const who = new URLSearchParams(call.search).get("driver_id");
      return page(who ? state.devices.filter((d) => d.driver_id === who) : state.devices);
    }
    const del = /^\/v1\/devices\/([^/]+)$/.exec(call.path);
    if (del && call.method === "DELETE") {
      state.revokes.push(del[1]!);
      const reply = options.revoke?.[Math.min(revokeN++, options.revoke.length - 1)] ?? {
        status: 204,
      };
      if (reply.status === 204) {
        const i = state.devices.findIndex((d) => d.id === del[1]);
        if (i >= 0) state.devices.splice(i, 1);
        const owner = state.drivers.find((d) => d.driver_id === D_SAMI);
        if (owner) owner.on_duty = false;
      }
      return reply;
    }
    return undefined;
  };
  return { handler, state };
}

/** What a real server would do with a PATCH, enough for the screen to read the new state back. */
function applyPatch(d: DriverListItem, body: Record<string, unknown>): Partial<DriverListItem> {
  const out: Partial<DriverListItem> = {};
  if (body.zones) out.zones = body.zones as string[];
  if ("licence_until" in body) out.licence_until = body.licence_until as string | null;
  Object.assign(out, paperStates({ ...d, ...out }));
  return out;
}

export const errorReply = (
  status: number,
  code: string,
  fields: { name: string; reason: string }[] = [],
): Reply => ({
  status,
  body: { error: { code, message: "SERVER TEXT, never shown", fields, trace_id: "tr-e2e" } },
});
