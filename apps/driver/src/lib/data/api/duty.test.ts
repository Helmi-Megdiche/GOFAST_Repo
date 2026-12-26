import { describe, expect, it, vi } from "vitest";
import { createApiDuty } from "./duty";
import { DutyRefused } from "../ports";

const DRIVER = "22222222-2222-4222-8222-222222222222";
const SINCE = "2026-12-15T09:00:00.000Z";

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const errorBody = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "t1" },
});

function setup(handler: (request: Request) => Promise<Response>, signedIn = true) {
  const fetchImpl = vi.fn(handler);
  const onUnauthorized = vi.fn();
  const duty = createApiDuty(
    {
      currentSession: () =>
        signedIn
          ? { driverId: DRIVER, firstName: "Sami", deviceId: "d", managerPhone: null }
          : null,
    },
    {
      fetch: fetchImpl,
      baseUrl: "http://d.test",
      locale: () => "fr",
      onServerTime: () => {},
      onUnauthorized,
    },
  );
  return { duty, fetchImpl, onUnauthorized };
}
const bodyOf = async (request: Request) => JSON.parse(await request.clone().text()) as unknown;

describe("LIV-02 duty API adapter: GET /v1/driver/duty", () => {
  it("LIV-02 200: the server state, with its own `since`", async () => {
    const { duty, fetchImpl } = setup(async () => json(200, { on_duty: true, since: SINCE }));
    expect(await duty.get(DRIVER)).toEqual({ onDuty: true, since: SINCE });
    expect(new URL(fetchImpl.mock.calls[0]![0].url).pathname).toBe("/v1/driver/duty");
  });

  it("LIV-02 200 never set: off with no time", async () => {
    const { duty } = setup(async () => json(200, { on_duty: false, since: null }));
    expect(await duty.get(DRIVER)).toEqual({ onDuty: false, since: null });
  });

  it("LIV-02 RV-28: a failed read throws, it never shows off duty as a default (401, 403, 500, bad body, lost answer)", async () => {
    for (const status of [401, 403, 500]) {
      const { duty } = setup(async () => json(status, errorBody("X")));
      await expect(duty.get(DRIVER)).rejects.toThrow();
    }
    const odd = setup(async () => json(200, { on_duty: "yes" }));
    await expect(odd.duty.get(DRIVER)).rejects.toThrow();
    const lost = setup(async () => Promise.reject(new TypeError("cut")));
    await expect(lost.duty.get(DRIVER)).rejects.toThrow();
  });

  it("LIV-02 401 tells onUnauthorized (the session is over)", async () => {
    const { duty, onUnauthorized } = setup(async () => json(401, errorBody("AUTH_REQUIRED")));
    await expect(duty.get(DRIVER)).rejects.toThrow();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("LIV-02 RV-19: not the signed-in driver, nothing is sent", async () => {
    const { duty, fetchImpl } = setup(async () => json(200, { on_duty: true, since: SINCE }));
    await expect(duty.get("someone-else")).rejects.toThrow();
    await expect(duty.set("someone-else", true)).rejects.toThrow();
    const out = setup(async () => json(200, {}), false);
    await expect(out.duty.get(DRIVER)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(out.fetchImpl).not.toHaveBeenCalled();
  });
});

describe("LIV-02 duty API adapter: PUT /v1/driver/duty", () => {
  it("LIV-02 200: sends on_duty and returns the new state", async () => {
    const { duty, fetchImpl } = setup(async () => json(200, { on_duty: true, since: SINCE }));
    expect(await duty.set(DRIVER, true)).toEqual({ onDuty: true, since: SINCE });
    const request = fetchImpl.mock.calls[0]![0];
    expect(request.method).toBe("PUT");
    expect(await bodyOf(request)).toEqual({ on_duty: true });
  });

  it("LIV-02 200 going off: sends false", async () => {
    const { duty, fetchImpl } = setup(async () => json(200, { on_duty: false, since: SINCE }));
    expect(await duty.set(DRIVER, false)).toEqual({ onDuty: false, since: SINCE });
    expect(await bodyOf(fetchImpl.mock.calls[0]![0])).toEqual({ on_duty: false });
  });

  it("LIV-02 409 on_duty/activeMission: DutyRefused activeMission", async () => {
    const { duty } = setup(async () =>
      json(409, errorBody("STATE_CONFLICT", [{ name: "on_duty", reason: "activeMission" }])),
    );
    const failure = await duty.set(DRIVER, false).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DutyRefused);
    expect((failure as DutyRefused).reason).toBe("activeMission");
  });

  it("LIV-02 409 request/busy and any unknown reason: a plain error, not a refusal", async () => {
    for (const field of [
      { name: "request", reason: "busy" },
      { name: "on_duty", reason: "somethingNew" },
    ]) {
      const { duty } = setup(async () => json(409, errorBody("STATE_CONFLICT", [field])));
      const failure = await duty.set(DRIVER, false).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(DutyRefused);
    }
  });

  it("LIV-02 400, 401, 403, 500 and a lost answer throw", async () => {
    for (const status of [400, 401, 403, 500]) {
      const { duty } = setup(async () => json(status, errorBody("X")));
      await expect(duty.set(DRIVER, true)).rejects.toThrow();
    }
    const lost = setup(async () => Promise.reject(new TypeError("cut")));
    await expect(lost.duty.set(DRIVER, true)).rejects.toThrow();
  });
});
