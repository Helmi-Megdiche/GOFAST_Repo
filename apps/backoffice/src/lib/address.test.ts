import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import { checkZone, loadOutlines, searchAddresses } from "./address";

// CMD-02 D8: the reads of the phone order's address. None throws, and a searched text is in no URL.

function client(answer: () => Response | Promise<Response>) {
  const seen: { line: string; body: string; cache: string }[] = [];
  const api = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      const url = new URL(request.url);
      seen.push({
        line: `${request.method} ${url.pathname}${url.search}`,
        body: await request.text(),
        cache: request.cache,
      });
      return answer();
    },
  });
  return { api, seen };
}
const json = (status: number, body: unknown) => () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const cut = () => {
  throw new TypeError("network");
};

const PIN = { x: 10.1805, y: 36.7988 };
const ZONE = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01";
const PLACE = {
  name: "Avenue de la Liberté",
  area: "Tunis",
  text: "Avenue de la Liberté, Tunis",
  pin: PIN,
  zone_id: ZONE,
};
const SIGNAL = new AbortController().signal;

describe("searchAddresses", () => {
  it("POSTs the text in the body, never cached, never in the URL", async () => {
    const { api, seen } = client(json(200, { available: true, suggestions: [PLACE] }));
    expect(await searchAddresses(api, "liberté", SIGNAL)).toEqual({
      status: "ok",
      suggestions: [{ name: PLACE.name, area: "Tunis", text: PLACE.text, pin: PIN, zoneId: ZONE }],
    });
    expect(seen).toEqual([
      {
        line: "POST /v1/address-searches",
        body: JSON.stringify({ text: "liberté" }),
        cache: "no-store",
      },
    ]);
  });

  it("drops a place whose position is not a pin of the map", async () => {
    const body = { available: true, suggestions: [{ ...PLACE, pin: { x: 0.5, y: 0.5 } }] };
    expect(await searchAddresses(client(json(200, body)).api, "x y z", SIGNAL)).toEqual({
      status: "ok",
      suggestions: [],
    });
  });

  it.each([
    ["off", json(200, { available: false, suggestions: [] })],
    ["429", json(429, {})],
    ["401", json(401, {})],
    ["500", json(500, {})],
    ["a cut", cut],
  ])("is unavailable when %s", async (_, answer) => {
    expect(await searchAddresses(client(answer).api, "abc", SIGNAL)).toEqual({
      status: "unavailable",
    });
  });
});

describe("checkZone", () => {
  const address = { text: "a", confirmed: true, zone: null, pin: null };

  it("asks by the pin when there is one, else by the délégation", async () => {
    const { api, seen } = client(
      json(200, { status: "in_zone", zone_id: ZONE, services: ["standard"] }),
    );
    expect(await checkZone(api, { ...address, pin: PIN, zoneId: ZONE })).toEqual({
      status: "in-zone",
      zone: ZONE,
      services: ["standard"],
    });
    await checkZone(api, { ...address, zoneId: ZONE });
    expect(seen.map((s) => s.body)).toEqual([
      JSON.stringify({ pin: PIN }),
      JSON.stringify({ zone_id: ZONE }),
    ]);
  });

  it("asks nothing with neither", async () => {
    const { api, seen } = client(json(200, {}));
    expect(await checkZone(api, address)).toEqual({ status: "unknown" });
    expect(seen).toEqual([]);
  });

  it.each([
    [json(200, { status: "out_of_zone" }), "out-of-zone"],
    [json(429, {}), "limited"],
    [json(401, {}), "unavailable"],
    [json(500, {}), "unavailable"],
    [cut, "unavailable"],
  ])("answers %# as %s", async (answer, status) => {
    expect(await checkZone(client(answer).api, { ...address, zoneId: ZONE })).toEqual({ status });
  });
});

describe("loadOutlines", () => {
  const items = [{ id: ZONE, outline: null }];

  it("reads once for a client, and again after a failure", async () => {
    let status = 500;
    const { api, seen } = client(() => json(status, { items })());
    expect(await loadOutlines(api)).toBeNull();
    status = 200;
    expect(await loadOutlines(api)).toEqual(items);
    expect(await loadOutlines(api)).toEqual(items);
    expect(seen).toHaveLength(2);
  });

  it("is null on a cut", async () => {
    expect(await loadOutlines(client(cut).api)).toBeNull();
  });
});
