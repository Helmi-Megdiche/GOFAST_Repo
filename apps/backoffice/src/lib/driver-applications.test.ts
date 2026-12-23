import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  acceptApplication,
  acceptBody,
  documentFileName,
  etatOf,
  fetchApplication,
  fetchApplications,
  openDocument,
  reasonOf,
  refuseApplication,
  tabOf,
} from "./driver-applications";

// BO-11 DR19 A14: the mapping of the driver application reads and writes, the tab in the address, the file name and the accept body.

const ID = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";
const PHONE = "+21620123456";

function client(status: number, body?: unknown, headers: Record<string, string> = {}) {
  const sent: { method: string; url: string; body: string }[] = [];
  const api = createApiClient({
    baseUrl: "http://api.test",
    fetch: async (request) => {
      sent.push({ method: request.method, url: request.url, body: await request.text() });
      return new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json", ...headers },
      });
    },
  });
  return { api, sent };
}
const cut = () =>
  createApiClient({
    baseUrl: "http://api.test",
    fetch: async () => {
      throw new TypeError("cut");
    },
  });
const error = (name: string, reason: string) => ({
  error: { code: "X", message: "server", fields: [{ name, reason }], trace_id: "t" },
});

describe("BO-11 DR19 the tab in the address", () => {
  it("no parameter or an unknown one is À étudier", () => {
    expect(tabOf(null)).toBe("received");
    expect(tabOf("zzz")).toBe("received");
    expect(tabOf("received")).toBe("received");
  });
  it("maps the three others both ways", () => {
    for (const [etat, tab] of [
      ["acceptees", "accepted"],
      ["refusees", "refused"],
      ["toutes", "all"],
    ] as const) {
      expect(tabOf(etat)).toBe(tab);
      expect(etatOf(tab)).toBe(etat);
    }
    expect(etatOf("received")).toBeNull();
  });
});

describe("BO-11 DR19 the reads", () => {
  const page = { items: [], next_cursor: null };
  it("asks for the state of the tab, and for no state on Toutes", async () => {
    const received = client(200, page);
    await fetchApplications(received.api, "received", null);
    expect(new URL(received.sent[0]!.url).search).toBe("?status=received&limit=20");
    const all = client(200, page);
    await fetchApplications(all.api, "all", "c2");
    expect(new URL(all.sent[0]!.url).search).toBe("?limit=20&cursor=c2");
  });
  it("maps a stale cursor, a 403 and a cut", async () => {
    expect(await fetchApplications(client(400).api, "all", "x")).toEqual({ status: "rejected" });
    expect(await fetchApplications(client(403).api, "all", null)).toEqual({ status: "forbidden" });
    expect(await fetchApplications(cut(), "all", null)).toEqual({ status: "unavailable" });
  });
  it("an id that is not a uuid is not found, with no call", async () => {
    const one = client(200, {});
    expect(await fetchApplication(one.api, "nope")).toEqual({ status: "notFound" });
    expect(one.sent).toEqual([]);
    expect(await fetchApplication(client(404).api, ID)).toEqual({ status: "notFound" });
  });
});

describe("BO-11 DR19 the file name", () => {
  it("is the reference, the kind and the extension of the type (jpeg is jpg)", () => {
    expect(documentFileName("CL-0001", "cin", "image/jpeg")).toBe("CL-0001-cin.jpg");
    expect(documentFileName("CL-0001", "licence", "image/png")).toBe("CL-0001-licence.png");
    expect(documentFileName("CL-0001", "vehicle_photo", "image/webp")).toBe(
      "CL-0001-vehicle_photo.webp",
    );
    expect(documentFileName("CL-0001", "insurance", "application/pdf")).toBe(
      "CL-0001-insurance.pdf",
    );
  });
});

describe("BO-11 DR19 the accept body", () => {
  it("sends no phone when the number is the application's, however it is typed", () => {
    expect(acceptBody(PHONE, "+216 20 123 456")).toEqual({});
    expect(acceptBody(PHONE, "20123456")).toEqual({});
  });
  it("sends the other number as the API takes it", () => {
    expect(acceptBody(PHONE, " 98 123 456 ")).toEqual({ phone: "+21698123456" });
  });
  it("an invalid number is null: nothing is sent", () => {
    expect(acceptBody(PHONE, "12 3")).toBeNull();
    expect(acceptBody(PHONE, "")).toBeNull();
  });
  it("a blank reason is null, a reason is trimmed", () => {
    expect(reasonOf("   \n ")).toBeNull();
    expect(reasonOf("  Permis expiré.  ")).toBe("Permis expiré.");
  });
});

describe("BO-11 DR19 the writes", () => {
  const detail = { id: ID, driver_id: "d" };
  it("sends the body as given", async () => {
    const accept = client(200, detail);
    expect(await acceptApplication(accept.api, ID, {})).toEqual({ status: "ok", item: detail });
    expect(accept.sent[0]).toMatchObject({ method: "POST", body: "{}" });
    const refuse = client(200, detail);
    await refuseApplication(refuse.api, ID, "Non.");
    expect(refuse.sent[0]!.body).toBe('{"reason":"Non."}');
  });
  it.each([
    [409, error("status", "alreadyDecided"), { status: "alreadyDecided" }],
    [409, error("request", "busy"), { status: "busy" }],
    [422, error("phone", "phoneTaken"), { status: "phoneTaken" }],
    [404, undefined, { status: "notFound" }],
    [403, undefined, { status: "forbidden" }],
    [401, undefined, { status: "unauthorized" }],
    [500, undefined, { status: "unavailable" }],
    [503, undefined, { status: "unavailable" }],
    [502, undefined, { status: "unsure" }],
    [504, undefined, { status: "unsure" }],
  ] as const)("a %i on accept", async (status, body, expected) => {
    expect(await acceptApplication(client(status, body).api, ID, {})).toEqual(expected);
  });
  it("a 429 carries the wait of Retry-After, and a cut is unsure", async () => {
    const limited = client(429, undefined, { "Retry-After": "120" });
    expect(await acceptApplication(limited.api, ID, {})).toEqual({
      status: "tooMany",
      seconds: 120,
    });
    expect(await refuseApplication(cut(), ID, "Non.")).toEqual({ status: "unsure" });
  });
});

describe("BO-11 DR19 opening a piece", () => {
  it.each([
    [404, { status: "refused", refusal: "gone" }],
    [403, { status: "refused", refusal: "forbidden" }],
    [401, { status: "unauthorized" }],
    [503, { status: "unavailable" }],
  ] as const)("a %i", async (status, expected) => {
    expect(await openDocument(client(status).api, ID, "cin")).toEqual(expected);
  });
  it("answers the bytes, and a cut is unavailable", async () => {
    const ok = client(200, "x");
    expect((await openDocument(ok.api, ID, "cin")).status).toBe("ok");
    expect(ok.sent[0]!.url).toBe(`http://api.test/v1/driver-applications/${ID}/documents/cin`);
    expect(await openDocument(cut(), ID, "cin")).toEqual({ status: "unavailable" });
  });
});
