import { describe, expect, it, vi } from "vitest";
import { createApiActivity } from "./activity";

const DRIVER = "22222222-2222-4222-8222-222222222222";
const ZONE = { id: "z1", name: "Centre", name_ar: "الوسط", name_en: "Centre" };

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const errorBody = (code: string, name: string, reason: string) => ({
  error: { code, message: "x", fields: [{ name, reason }], trace_id: "t1" },
});

const HISTORY = {
  month: "2026-11",
  first_month: "2026-10",
  last_month: "2026-11",
  week: { from: "2026-11-02", to: "2026-11-04", missions: 3, succeeded: 2 },
  missions: 3,
  succeeded: 2,
  deliveries_timed: 2,
  deliveries_on_time: 1,
  ratings: 2,
  stars_total: 9,
  days: [{ day: "2026-11-04", missions: 3, succeeded: 2 }],
};
const PLANNING = {
  days: [
    {
      day: "2026-11-04",
      state: "working",
      shift: { start_time: "09:00", end_time: "17:00", zones: [ZONE] },
      unavailable: false,
      rounds: [{ id: "r1", name: "Centre", start_at: "2026-11-04T08:00:00Z", stop_count: 8 }],
    },
  ],
};

function setup(handler: (request: Request) => Promise<Response>, driver: string | null = DRIVER) {
  const fetchImpl = vi.fn(handler);
  const onUnauthorized = vi.fn();
  let current = driver;
  const activity = createApiActivity(
    {
      currentSession: () =>
        current === null
          ? null
          : { driverId: current, firstName: "Sami", deviceId: "d", managerPhone: null },
    },
    {
      fetch: fetchImpl,
      baseUrl: "http://d.test",
      locale: () => "fr",
      onServerTime: () => {},
      onUnauthorized,
    },
  );
  return {
    activity,
    fetchImpl,
    onUnauthorized,
    switchDriver: (id: string | null) => (current = id),
  };
}
const urlOf = (mock: ReturnType<typeof vi.fn>) => new URL((mock.mock.calls[0]![0] as Request).url);

describe("LIV-11 activity API adapter", () => {
  it("LIV-11 reads a month and maps the names", async () => {
    const { activity, fetchImpl } = setup(async () => json(200, HISTORY));
    expect(await activity.history("2026-11")).toMatchObject({
      ok: true,
      value: { firstMonth: "2026-10", deliveriesOnTime: 1, starsTotal: 9 },
    });
    expect(urlOf(fetchImpl).pathname).toBe("/v1/driver/history");
    expect(urlOf(fetchImpl).search).toBe("?month=2026-11");
  });

  it("LIV-11 asks no month for the current one", async () => {
    const { activity, fetchImpl } = setup(async () => json(200, HISTORY));
    await activity.history();
    expect(urlOf(fetchImpl).search).toBe("");
  });

  it("LIV-11 reads a day", async () => {
    const { activity, fetchImpl } = setup(async () =>
      json(200, {
        day: "2026-11-04",
        items: [
          {
            mission_id: "m1",
            tracking_number: "FG-7K4M-2QXP",
            kind: "delivery",
            zone: ZONE,
            done_at: "2026-11-04T09:00:00Z",
            succeeded: false,
          },
        ],
      }),
    );
    expect(await activity.historyDay("2026-11-04")).toMatchObject({
      ok: true,
      value: { items: [{ trackingCode: "FG-7K4M-2QXP", zone: { nameAr: "الوسط" } }] },
    });
    expect(urlOf(fetchImpl).pathname).toBe("/v1/driver/history/2026-11-04");
  });

  it("LIV-11 reads the planning and sends the whole list of unavailable days", async () => {
    const bodies: unknown[] = [];
    const { activity } = setup(async (request) => {
      if (request.method === "PUT") bodies.push(await request.clone().json());
      return json(200, PLANNING);
    });
    expect(await activity.planning()).toMatchObject({
      ok: true,
      value: { days: [{ shift: { startTime: "09:00" }, rounds: [{ stopCount: 8 }] }] },
    });
    expect((await activity.setUnavailableDays(["2026-11-05"])).ok).toBe(true);
    expect(bodies).toEqual([{ days: ["2026-11-05"] }]);
  });

  it("LIV-11 maps outOfRange on a 400 and a 422", async () => {
    const month = setup(async () =>
      json(400, errorBody("VALIDATION_FAILED", "month", "outOfRange")),
    );
    expect(await month.activity.history("2020-01")).toEqual({ ok: false, reason: "outOfRange" });
    const day = setup(async () => json(422, errorBody("RULE_REFUSED", "days.0", "outOfRange")));
    expect(await day.activity.setUnavailableDays(["2026-11-01"])).toEqual({
      ok: false,
      reason: "outOfRange",
    });
  });

  it("LIV-11 says sessionEnded on 401, offline on a lost answer, unavailable otherwise", async () => {
    const ended = setup(async () => json(401, errorBody("AUTH_REQUIRED", "x", "y")));
    expect(await ended.activity.planning()).toEqual({ ok: false, reason: "sessionEnded" });
    expect(ended.onUnauthorized).toHaveBeenCalled();
    const lost = setup(async () => Promise.reject(new TypeError("cut")));
    expect(await lost.activity.planning()).toEqual({ ok: false, reason: "offline" });
    const broken = setup(async () => json(500, {}));
    expect(await broken.activity.planning()).toEqual({ ok: false, reason: "unavailable" });
    const wrong = setup(async () => json(200, { days: [{ day: "2026-11-04" }] }));
    expect(await wrong.activity.planning()).toEqual({ ok: false, reason: "unavailable" });
  });

  it("LIV-11 sends nothing without a driver and drops an answer for another one", async () => {
    const none = setup(async () => json(200, PLANNING), null);
    expect(await none.activity.planning()).toEqual({ ok: false, reason: "sessionEnded" });
    expect(none.fetchImpl).not.toHaveBeenCalled();
    const changed = setup(async () => {
      changed.switchDriver("another");
      return json(200, PLANNING);
    });
    expect(await changed.activity.planning()).toEqual({ ok: false, reason: "sessionEnded" });
  });
});

const paper = (name: string, over: object = {}) => ({
  paper: name,
  state: "ok",
  until: "2027-03-14",
  days_left: 80,
  to_renew: false,
  blocks_missions: false,
  ...over,
});
const VEHICLE = {
  vehicle: { kind: "moto", plate: "123 TU 4567" },
  papers: [
    paper("licence"),
    paper("insurance", { state: "missing", until: null, days_left: null, blocks_missions: true }),
    paper("inspection", { to_renew: true, days_left: 28 }),
  ],
};

describe("ZC8 GES-03 own vehicle API adapter", () => {
  it("ZC8 GES-03 reads the vehicle and its three papers and maps the names", async () => {
    const { activity, fetchImpl } = setup(async () => json(200, VEHICLE));
    const result = await activity.vehicle();
    expect(urlOf(fetchImpl).pathname).toBe("/v1/driver/vehicle");
    expect(result).toMatchObject({
      ok: true,
      value: {
        vehicle: { kind: "moto", plate: "123 TU 4567" },
        papers: [
          { paper: "licence", daysLeft: 80, toRenew: false, blocksMissions: false },
          { paper: "insurance", state: "missing", until: null, blocksMissions: true },
          { paper: "inspection", toRenew: true },
        ],
      },
    });
  });

  it("ZC8 GES-03 takes no vehicle, and a null kind or plate", async () => {
    for (const vehicle of [null, { kind: null, plate: null }]) {
      const { activity } = setup(async () => json(200, { ...VEHICLE, vehicle }));
      expect(await activity.vehicle()).toMatchObject({ ok: true, value: { vehicle } });
    }
  });

  const [licence, insurance, inspection] = VEHICLE.papers;
  it.each([
    ["two papers", { ...VEHICLE, papers: [licence, insurance] }],
    ["another order", { ...VEHICLE, papers: [insurance, licence, inspection] }],
    ["a fourth paper", { ...VEHICLE, papers: [...VEHICLE.papers, inspection] }],
    [
      "an unknown state",
      { ...VEHICLE, papers: [paper("licence", { state: "soon" }), insurance, inspection] },
    ],
    [
      "a day that does not exist",
      { ...VEHICLE, papers: [paper("licence", { until: "2027-02-30" }), insurance, inspection] },
    ],
    [
      "a valid paper with no date",
      { ...VEHICLE, papers: [paper("licence", { until: null }), insurance, inspection] },
    ],
    ["an unknown kind", { ...VEHICLE, vehicle: { kind: "bus", plate: null } }],
    ["no vehicle field", { papers: VEHICLE.papers }],
  ])("ZC8 GES-03 refuses %s", async (_name, body) => {
    const { activity } = setup(async () => json(200, body));
    expect(await activity.vehicle()).toEqual({ ok: false, reason: "unavailable" });
  });

  it("ZC8 GES-03 a lost answer is offline and writes nothing to the phone", async () => {
    localStorage.clear();
    const lost = setup(async () => {
      throw new TypeError("failed to fetch");
    });
    expect(await lost.activity.vehicle()).toEqual({ ok: false, reason: "offline" });
    await setup(async () => json(200, VEHICLE)).activity.vehicle();
    expect(localStorage.length).toBe(0);
  });
});
