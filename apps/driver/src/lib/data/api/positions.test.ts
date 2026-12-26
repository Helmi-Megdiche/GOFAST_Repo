import { describe, expect, it, vi } from "vitest";
import { createApiPositions } from "./positions";

const DRIVER = "22222222-2222-4222-8222-222222222222";
const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const errorBody = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "t1" },
});
const item = (id: string) => ({
  eventId: id,
  occurredAt: "2026-12-16T10:00:00.000Z",
  lat: 36.8,
  lng: 10.18,
  accuracyM: 10,
});

function setup(handler: (request: Request) => Promise<Response>, signedIn = true) {
  const fetchImpl = vi.fn(handler);
  const onUnauthorized = vi.fn();
  const port = createApiPositions(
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
  return { port, fetchImpl, onUnauthorized };
}

describe("T13 LIV-02 positions API adapter: POST /v1/positions", () => {
  it("T13 200: sends snake_case items and returns the counts", async () => {
    const { port, fetchImpl } = setup(async () => json(200, { recorded: 1, ignored: 1 }));
    expect(await port.send(DRIVER, [item("a"), item("b")])).toEqual({
      kind: "ok",
      recorded: 1,
      ignored: 1,
    });
    const request = fetchImpl.mock.calls[0]![0];
    expect(request.method).toBe("POST");
    expect(new URL(request.url).pathname).toBe("/v1/positions");
    expect(JSON.parse(await request.clone().text())).toEqual({
      items: [
        {
          event_id: "a",
          occurred_at: "2026-12-16T10:00:00.000Z",
          lat: 36.8,
          lng: 10.18,
          accuracy_m: 10,
        },
        {
          event_id: "b",
          occurred_at: "2026-12-16T10:00:00.000Z",
          lat: 36.8,
          lng: 10.18,
          accuracy_m: 10,
        },
      ],
    });
  });

  it("T13 400 on items[1].occurred_at: only that index is invalid", async () => {
    const { port } = setup(async () =>
      json(
        400,
        errorBody("VALIDATION_FAILED", [{ name: "items[1].occurred_at", reason: "future" }]),
      ),
    );
    expect(await port.send(DRIVER, [item("a"), item("b"), item("c")])).toEqual({
      kind: "invalid",
      indexes: [1],
    });
  });

  it("T13 R402 400 inTheFuture says so: the sender dates the point again instead of dropping it", async () => {
    const { port } = setup(async () =>
      json(
        400,
        errorBody("VALIDATION_FAILED", [{ name: "items[0].occurred_at", reason: "inTheFuture" }]),
      ),
    );
    expect(await port.send(DRIVER, [item("a"), item("b")])).toEqual({
      kind: "invalid",
      indexes: [0],
      ahead: true,
    });
  });

  it("T13 400 with no readable index drops the whole batch", async () => {
    const { port } = setup(async () => json(400, errorBody("VALIDATION_FAILED")));
    expect(await port.send(DRIVER, [item("a"), item("b")])).toEqual({
      kind: "invalid",
      indexes: [0, 1],
    });
  });

  it("T13 409 eventReused is a conflict", async () => {
    const { port } = setup(async () =>
      json(409, errorBody("STATE_CONFLICT", [{ name: "event_id", reason: "eventReused" }])),
    );
    expect(await port.send(DRIVER, [item("a")])).toEqual({ kind: "conflict" });
  });

  it("T13 401 tells onUnauthorized and ends; 403 ends", async () => {
    const a = setup(async () => json(401, errorBody("AUTH_REQUIRED")));
    expect(await a.port.send(DRIVER, [item("a")])).toEqual({ kind: "ended" });
    expect(a.onUnauthorized).toHaveBeenCalledTimes(1);
    const b = setup(async () => json(403, errorBody("ACCESS_DENIED")));
    expect(await b.port.send(DRIVER, [item("a")])).toEqual({ kind: "ended" });
  });

  it("T13 500, a lost answer and a bad 200 body keep the points (unavailable)", async () => {
    expect(
      await setup(async () => json(500, errorBody("INTERNAL_ERROR"))).port.send(DRIVER, [
        item("a"),
      ]),
    ).toEqual({ kind: "unavailable" });
    expect(
      await setup(async () => Promise.reject(new TypeError("cut"))).port.send(DRIVER, [item("a")]),
    ).toEqual({ kind: "unavailable" });
    expect(await setup(async () => json(200, { nope: 1 })).port.send(DRIVER, [item("a")])).toEqual({
      kind: "unavailable",
    });
  });

  it("T13 not the signed-in driver: nothing is sent", async () => {
    const { port, fetchImpl } = setup(async () => json(200, { recorded: 1, ignored: 0 }));
    expect(await port.send("someone-else", [item("a")])).toEqual({ kind: "ended" });
    const out = setup(async () => json(200, {}), false);
    expect(await out.port.send(DRIVER, [item("a")])).toEqual({ kind: "ended" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(out.fetchImpl).not.toHaveBeenCalled();
  });
});
