import type { components } from "@fastgo/contract";
import { isDay } from "../../calendar";
import {
  PAPER_KINDS,
  PLANNING_STATES,
  type ActivityPort,
  type ActivityRefusal,
  type ActivityResult,
  type DriverAuthPort,
  type DriverHistory,
  type HistoryDay,
  type OwnVehicle,
  type Planning,
  type PlanningZone,
} from "../ports";
import { createApiClient, type ApiClientOptions } from "./client";
import { NetworkError, asErrorBody } from "./errors";

type Wire = components["schemas"];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null;
const isText = (v: unknown): v is string => typeof v === "string";
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isDayText = (v: unknown) => isText(v) && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isMonthText = (v: unknown) => isText(v) && /^\d{4}-\d{2}$/.test(v);
const isTime = (v: unknown) => isText(v) && /^\d{2}:\d{2}$/.test(v);
const isInstant = (v: unknown) => isText(v) && !Number.isNaN(Date.parse(v));
const isList = (v: unknown, row: (item: unknown) => boolean) => Array.isArray(v) && v.every(row);
const has = (v: unknown, rules: Record<string, (field: unknown) => boolean>) =>
  isObj(v) && Object.entries(rules).every(([key, rule]) => rule(v[key]));

const isZone = (v: unknown) =>
  has(v, { id: isText, name: isText, name_ar: isText, name_en: isText });
const counts = { missions: isCount, succeeded: isCount };

const isHistory = (v: unknown): v is Wire["DriverHistory"] =>
  has(v, {
    ...counts,
    month: isMonthText,
    first_month: isMonthText,
    last_month: isMonthText,
    week: (w) => w === null || has(w, { ...counts, from: isDayText, to: isDayText }),
    deliveries_timed: isCount,
    deliveries_on_time: isCount,
    ratings: isCount,
    stars_total: isCount,
    days: (d) => isList(d, (row) => has(row, { ...counts, day: isDayText })),
  });

const isHistoryDay = (v: unknown): v is Wire["DriverHistoryDay"] =>
  has(v, {
    day: isDayText,
    items: (items) =>
      isList(items, (m) =>
        has(m, {
          mission_id: isText,
          tracking_number: isText,
          kind: (k) => k === "pickup" || k === "delivery",
          zone: (z) => z === null || isZone(z),
          done_at: isInstant,
          succeeded: (s) => typeof s === "boolean",
        }),
      ),
  });

const isPlanning = (v: unknown): v is Wire["DriverPlanning"] =>
  has(v, {
    days: (days) =>
      isList(days, (d) =>
        has(d, {
          day: isDayText,
          state: (s) => (PLANNING_STATES as readonly unknown[]).includes(s),
          shift: (s) =>
            s === null ||
            has(s, { start_time: isTime, end_time: isTime, zones: (z) => isList(z, isZone) }),
          unavailable: (u) => typeof u === "boolean",
          rounds: (r) =>
            isList(r, (round) =>
              has(round, { id: isText, name: isText, start_at: isInstant, stop_count: isCount }),
            ),
        }),
      ),
  });

const VEHICLE_KINDS: readonly unknown[] = ["scooter", "moto", "voiture", "utilitaire_leger"];

/** Exactly the three papers, in order. A missing paper has no date, the others have one. */
const isOwnVehicle = (v: unknown): v is Wire["DriverOwnVehicle"] =>
  has(v, {
    vehicle: (own) =>
      own === null ||
      has(own, {
        kind: (k) => k === null || VEHICLE_KINDS.includes(k),
        plate: (p) => p === null || isText(p),
      }),
    papers: (papers) =>
      Array.isArray(papers) &&
      papers.length === PAPER_KINDS.length &&
      papers.every((p: unknown, index) => {
        if (!isObj(p) || p.paper !== PAPER_KINDS[index]) return false;
        if (typeof p.to_renew !== "boolean" || typeof p.blocks_missions !== "boolean") return false;
        if (p.state === "missing") return p.until === null && p.days_left === null;
        return (
          (p.state === "ok" || p.state === "expired") &&
          isText(p.until) &&
          isDay(p.until) &&
          Number.isInteger(p.days_left)
        );
      }),
  });

const toOwnVehicle = (v: Wire["DriverOwnVehicle"]): OwnVehicle => ({
  vehicle: v.vehicle === null ? null : { kind: v.vehicle.kind, plate: v.vehicle.plate },
  papers: v.papers.map((p) => ({
    paper: p.paper,
    state: p.state,
    until: p.until,
    daysLeft: p.days_left,
    toRenew: p.to_renew,
    blocksMissions: p.blocks_missions,
  })),
});

const toZone = (z: Wire["PlanningZone"]): PlanningZone => ({
  id: z.id,
  name: z.name,
  nameAr: z.name_ar,
  nameEn: z.name_en,
});

const toHistory = (h: Wire["DriverHistory"]): DriverHistory => ({
  month: h.month,
  firstMonth: h.first_month,
  lastMonth: h.last_month,
  week: h.week,
  missions: h.missions,
  succeeded: h.succeeded,
  deliveriesTimed: h.deliveries_timed,
  deliveriesOnTime: h.deliveries_on_time,
  ratings: h.ratings,
  starsTotal: h.stars_total,
  days: h.days,
});

const toHistoryDay = (d: Wire["DriverHistoryDay"]): HistoryDay => ({
  day: d.day,
  items: d.items.map((m) => ({
    missionId: m.mission_id,
    trackingCode: m.tracking_number,
    kind: m.kind,
    zone: m.zone === null ? null : toZone(m.zone),
    doneAt: m.done_at,
    succeeded: m.succeeded,
  })),
});

const toPlanning = (p: Wire["DriverPlanning"]): Planning => ({
  days: p.days.map((d) => ({
    day: d.day,
    state: d.state,
    shift:
      d.shift === null
        ? null
        : {
            startTime: d.shift.start_time,
            endTime: d.shift.end_time,
            zones: d.shift.zones.map(toZone),
          },
    unavailable: d.unavailable,
    rounds: d.rounds.map((r) => ({
      id: r.id,
      name: r.name,
      startAt: r.start_at,
      stopCount: r.stop_count,
    })),
  })),
});

/** 400 (a month or a day outside the history) and 422 (an unavailable day outside the planning) carry `outOfRange` on the field. */
function refusal(status: number, error: unknown): ActivityRefusal {
  if (status === 401) return "sessionEnded";
  if (
    (status === 400 || status === 422) &&
    asErrorBody(error)?.error.fields.some((f) => f.reason === "outOfRange")
  )
    return "outOfRange";
  return "unavailable";
}

/** The API adapter of the driver's history, planning (LIV-11) and vehicle (ZC8), in the `missions` domain. A lost answer is `offline`. */
export function createApiActivity(
  auth: Pick<DriverAuthPort, "currentSession">,
  options: ApiClientOptions = {},
): ActivityPort {
  const client = createApiClient(options);
  const signedIn = () => auth.currentSession()?.driverId ?? null;

  async function call<W, T>(
    run: () => Promise<{ data?: unknown; response: Response; error?: unknown }>,
    valid: (data: unknown) => data is W,
    map: (data: W) => T,
  ): Promise<ActivityResult<T>> {
    const driver = signedIn();
    if (driver === null) return { ok: false, reason: "sessionEnded" };
    try {
      const { data, response, error } = await run();
      // An answer that arrives after the driver changed belongs to the previous one: it is dropped.
      if (response.status === 200 && signedIn() !== driver)
        return { ok: false, reason: "sessionEnded" };
      if (response.status !== 200) return { ok: false, reason: refusal(response.status, error) };
      return valid(data) ? { ok: true, value: map(data) } : { ok: false, reason: "unavailable" };
    } catch (caught) {
      if (caught instanceof NetworkError) return { ok: false, reason: "offline" };
      throw caught;
    }
  }

  return {
    history: (month) =>
      call(
        () =>
          client.GET("/v1/driver/history", {
            params: { query: month === undefined ? {} : { month } },
          }),
        isHistory,
        toHistory,
      ),

    historyDay: (day) =>
      call(
        () => client.GET("/v1/driver/history/{day}", { params: { path: { day } } }),
        isHistoryDay,
        toHistoryDay,
      ),

    planning: () => call(() => client.GET("/v1/driver/planning"), isPlanning, toPlanning),

    vehicle: () => call(() => client.GET("/v1/driver/vehicle"), isOwnVehicle, toOwnVehicle),

    setUnavailableDays: (days) =>
      call(
        () => client.PUT("/v1/driver/unavailable-days", { body: { days } }),
        isPlanning,
        toPlanning,
      ),
  };
}
