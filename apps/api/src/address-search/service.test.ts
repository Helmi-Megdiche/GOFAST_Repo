import { describe, expect, it } from "vitest";
import { PHOTON_MAX_BYTES } from "./photon.ts";
import type { SearchZone } from "./query.ts";
import { AddressSearchService } from "./service.ts";

const ZONES: SearchZone[] = [
  { id: "marsa", names: ["La Marsa"], box: { minLng: 10, minLat: 36, maxLng: 10.1, maxLat: 36.1 } },
];
const TEXT = "12 rue Secrete, La Marsa"; // three asks
const place = (name: string | undefined, x = 10, y = 36, extra: object = {}) => ({
  geometry: { coordinates: [x, y] },
  properties: { ...(name ? { name } : {}), ...extra },
});
const ok = (...features: object[]) => new Response(JSON.stringify({ features }));

function make(
  fetcher: (url: URL, signal: AbortSignal) => Promise<Response>,
  url = "http://search.test",
) {
  const calls: URL[] = [];
  const warnings: string[] = [];
  let clock = 0;
  const service = new AddressSearchService({
    port: {
      zones: async () => ZONES,
      zonesAt: async (points) => points.map((p) => (p.x < 10.1 ? "marsa" : null)),
    },
    limiter: { hit: async () => ({ allowed: true, count: 1, retryAfterMs: 0 }) },
    keys: { mac: () => "k" },
    url: url || undefined,
    fetch: (async (input: string, init: RequestInit) => {
      calls.push(new URL(input));
      return fetcher(new URL(input), init.signal!);
    }) as typeof fetch,
    now: () => new Date(clock),
    timeoutMs: 20,
    warn: (message) => warnings.push(message),
  });
  const search = (text = TEXT) => service.search({ text }, { ip: "198.51.100.1" });
  return { search, calls, warnings, advance: (ms: number) => (clock += ms) };
}
const OFF = { available: false, suggestions: [] };

describe("CMD-02: the address search", () => {
  it("is off without a URL and calls nothing", async () => {
    const t = make(async () => ok(), "");
    expect(await t.search()).toEqual(OFF);
    expect(t.calls).toHaveLength(0);
  });

  it("sends the measured parameters", async () => {
    const t = make(async () => ok());
    await t.search();
    expect(t.calls.map((u) => u.searchParams.get("bbox"))).toEqual([null, "10,36,10.1,36.1", null]);
    expect(Object.fromEntries(t.calls[0]!.searchParams)).toEqual({
      q: TEXT,
      lang: "fr",
      limit: "15",
      lat: "36.81",
      lon: "10.18",
      zoom: "8",
      location_bias_scale: "0.2",
      countrycode: "TN",
    });
  });

  it("is unavailable when the server does not answer in time, and warns once a minute without the text", async () => {
    const t = make(
      (_url, signal) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error(`aborted ${TEXT}`))),
        ),
    );
    expect(await t.search()).toEqual(OFF);
    expect(await t.search()).toEqual(OFF);
    expect(t.warnings).toEqual(['{"event":"address_search_failed","kind":"timeout"}']);
    t.advance(60_000);
    await t.search();
    expect(t.warnings).toHaveLength(2);
  });

  it.each([
    ["network", async () => Promise.reject(new Error(`connect ${TEXT}`))],
    ["status", async () => new Response(TEXT, { status: 500 })],
    ["body", async () => new Response(`{${TEXT}`)],
    ["body", async () => new Response('{"message":"no"}')],
    ["too_large", async () => new Response(" ".repeat(PHOTON_MAX_BYTES + 1))],
  ])("is unavailable on a %s failure and logs the kind only", async (kind, fetcher) => {
    const t = make(fetcher);
    expect(await t.search()).toEqual(OFF);
    expect(t.warnings).toEqual([`{"event":"address_search_failed","kind":"${kind}"}`]);
  });

  it("uses the asks that answer when one fails", async () => {
    const t = make(async (url) =>
      url.searchParams.has("bbox") ? new Response("", { status: 503 }) : ok(place("Rue Secrete")),
    );
    const out = await t.search();
    expect(out.available).toBe(true);
    expect(out.suggestions.map((s) => s.name)).toEqual(["Rue Secrete"]);
  });

  it("gives five places, drops a nameless one and the same name nearby, and shapes each", async () => {
    const t = make(async () =>
      ok(
        place(undefined, 10.02, 36),
        place("Rue Secrete", 10.0000004, 36, { district: "Sidi Daoud", city: "La Marsa" }),
        place("Rue Secrete", 10.001, 36), // about 90 m from the first
        place("Rue Secrete", 10.2, 36, { locality: "Gammarth", city: "Rue Secrete" }),
        ...["A", "B", "C", "D", "E"].map((name) => place(name, 10.05, 36.05)),
      ),
    );
    const { suggestions } = await t.search();
    expect(suggestions).toHaveLength(5);
    expect(suggestions[0]).toEqual({
      name: "Rue Secrete",
      area: "Sidi Daoud, La Marsa",
      text: "12 Rue Secrete, La Marsa",
      pin: { x: 10, y: 36 },
      zone_id: "marsa",
    });
    expect(suggestions.filter((s) => s.name === "Rue Secrete")).toHaveLength(2);
    expect(suggestions.find((s) => s.zone_id === null)).toMatchObject({ area: "Gammarth" });
    expect(suggestions.every((s) => s.name)).toBe(true);
  });
});
