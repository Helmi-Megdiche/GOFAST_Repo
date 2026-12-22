import { describe, expect, it } from "vitest";
import type { BackofficeRole } from "@fastgo/domain";
import type { ApiClient } from "./api";
import {
  canIssueDrafts,
  draftRefusalOf,
  fetchOpenDrafts,
  isMonthOver,
  issueDrafts,
  issueSeenDraft,
  type DraftStep,
  type InvoiceDraft,
} from "./invoice-drafts";
import { todayTunis } from "./dates";

describe("FIN-02 the month is over in Africa/Tunis", () => {
  it("is over only from the first day of the next month, also across a year", () => {
    expect(isMonthOver("2026-12", "2026-12-31")).toBe(false);
    expect(isMonthOver("2026-12", "2027-01-01")).toBe(true);
    expect(isMonthOver("2026-11", "2026-12-01")).toBe(true);
    expect(isMonthOver("2027-01", "2026-12-31")).toBe(false);
  });
  it("follows the Tunis date, one hour ahead of UTC", () => {
    expect(isMonthOver("2026-12", todayTunis(new Date("2026-12-31T22:59:00Z")))).toBe(false);
    expect(isMonthOver("2026-12", todayTunis(new Date("2026-12-31T23:00:00Z")))).toBe(true);
  });
});

describe("DR25 who issues", () => {
  const roles: Record<BackofficeRole, boolean> = {
    management: false,
    operations: false,
    agent: false,
    logistics: false,
    customer_service: false,
    accountant: true,
    cashier: false,
    admin: false,
  };
  it.each(Object.entries(roles))("%s: %s", (role, may) => {
    expect(canIssueDrafts(role as BackofficeRole)).toBe(may);
  });
});

describe("FIN-02 R602 R603 the refusals of an issue", () => {
  const body = (code: string, reason?: string) => ({
    error: { code, fields: reason ? [{ name: "x", reason }] : [] },
  });
  it.each([
    [409, body("STATE_CONFLICT", "alreadyIssued"), "alreadyIssued"],
    [409, body("STATE_CONFLICT", "periodOpen"), "periodOpen"],
    [409, body("STATE_CONFLICT", "noContract"), "noContract"],
    [409, body("STATE_CONFLICT", "noBuyer"), "noBuyer"],
    [409, body("STATE_CONFLICT", "busy"), "busy"],
    [409, body("KEY_REUSED"), "keyReused"],
    [409, body("STATE_CONFLICT"), "stale"],
    [403, body("ACCESS_DENIED"), "forbidden"],
    [404, body("NOT_FOUND"), "notFound"],
    [400, body("VALIDATION_FAILED"), "invalid"],
    [422, body("RULE_REFUSED"), "invalid"],
    [500, body("INTERNAL"), null],
    [503, undefined, null],
  ])("%i %j: %s", (status, answer, refusal) => {
    expect(draftRefusalOf(status, answer)).toBe(refusal);
  });
});

const draft = (id: string): InvoiceDraft => ({
  id,
  company_id: `c-${id}`,
  company_name: id,
  period: "2026-11",
  status: "open",
  order_count: 1,
  net_millimes: 1000,
  vat_millimes: null,
  stamp_millimes: null,
  total_millimes: 1000,
  invoice_id: null,
  updated_at: "2026-11-30T10:00:00Z",
});
const ok: DraftStep = { status: "ok", item: {} as never };
const refused = (refusal: "alreadyIssued" | "noContract" | "busy"): DraftStep => ({
  status: "refused",
  refusal,
});

describe("FIN-02 issuing the month", () => {
  it("R202: one call per draft in order; a cut or busy call keeps its key, a definitive answer drops it", async () => {
    const keys = new Map<string, string>();
    const sent: [string, string][] = [];
    const answers: Record<string, DraftStep[]> = {
      a: [ok],
      b: [{ status: "unavailable" }, ok],
      c: [refused("busy"), ok],
      d: [refused("alreadyIssued")],
      e: [refused("noContract"), ok],
    };
    const run = (drafts: InvoiceDraft[]) =>
      issueDrafts({
        drafts,
        keys,
        send: (d, key) => {
          sent.push([d.id, key]);
          return Promise.resolve(answers[d.id]!.shift()!);
        },
        onProgress: () => {},
      });
    const first = await run(["a", "b", "c", "d", "e"].map(draft));
    expect(sent.map(([id]) => id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(first.issued.map((d) => d.id)).toEqual(["a"]);
    expect(first.skipped.map((d) => d.id)).toEqual(["d"]);
    expect(first.failed.map((f) => [f.draft.id, f.refusal])).toEqual([
      ["b", "unavailable"],
      ["c", "busy"],
      ["e", "noContract"],
    ]);
    const second = await run(first.failed.map((f) => f.draft));
    expect(second.issued.map((d) => d.id)).toEqual(["b", "c", "e"]);
    const keysOf = (id: string) => sent.filter(([d]) => d === id).map(([, key]) => key);
    expect(keysOf("b")[1]).toBe(keysOf("b")[0]);
    expect(keysOf("c")[1]).toBe(keysOf("c")[0]);
    expect(keysOf("e")[1]).not.toBe(keysOf("e")[0]);
    expect(new Set(sent.map(([, key]) => key)).size).toBe(6);
  });

  it("stops at a 401, and when asked to", async () => {
    let calls = 0;
    const base = {
      drafts: [draft("a"), draft("b")],
      keys: new Map<string, string>(),
      send: () => {
        calls += 1;
        return Promise.resolve<DraftStep>({ status: "unauthorized" });
      },
      onProgress: () => {},
    };
    expect((await issueDrafts(base)).unauthorized).toBe(true);
    expect(calls).toBe(1);
    await issueDrafts({ ...base, stopped: () => true });
    expect(calls).toBe(1);
  });
});

describe("FIN-02 every open draft", () => {
  const client = (pages: { status: number; items?: InvoiceDraft[]; next?: string | null }[]) => {
    const asked: unknown[] = [];
    return {
      asked,
      api: {
        GET: (_: string, init: { params: { query: unknown } }) => {
          asked.push(init.params.query);
          const page = pages.shift()!;
          return Promise.resolve({
            response: new Response(null, { status: page.status }),
            data: page.items ? { items: page.items, next_cursor: page.next ?? null } : undefined,
          });
        },
      } as unknown as ApiClient,
    };
  };
  it("reads all pages, 100 at a time", async () => {
    const { api, asked } = client([
      { status: 200, items: [draft("a")], next: "1" },
      { status: 200, items: [draft("b")] },
    ]);
    const all = await fetchOpenDrafts(api);
    expect(Array.isArray(all) && all.map((d) => d.id)).toEqual(["a", "b"]);
    expect(asked).toEqual([
      { status: "open", limit: 100 },
      { status: "open", limit: 100, cursor: "1" },
    ]);
  });
  it("answers null when a page cannot be read, and tells a 401 apart", async () => {
    const cut = client([{ status: 200, items: [draft("a")], next: "1" }, { status: 500 }]);
    expect(await fetchOpenDrafts(cut.api)).toBeNull();
    expect(await fetchOpenDrafts(client([{ status: 401 }]).api)).toBe("unauthorized");
  });
});

describe("FIN-02 R602 a draft is issued only as it was shown", () => {
  const seen = {
    id: "d1",
    status: "open",
    period: "2026-11",
    order_count: 1,
    net_millimes: 9500,
    vat_millimes: null,
    stamp_millimes: null,
    total_millimes: 9500,
    updated_at: "2026-11-15T10:00:00Z",
  } as InvoiceDraft;
  const run = async (now: object | null, status = 200) => {
    let posts = 0;
    const client = {
      GET: () =>
        Promise.resolve({ data: now ?? undefined, response: new Response(null, { status }) }),
      POST: () => {
        posts += 1;
        return Promise.resolve({
          data: { id: "i1" },
          response: new Response(null, { status: 200 }),
        });
      },
    } as unknown as ApiClient;
    return { answer: await issueSeenDraft(client, seen, "k"), posts };
  };
  it("unchanged, or issued meanwhile (a replay by key): the API is asked", async () => {
    expect(await run(seen)).toMatchObject({ answer: { status: "ok" }, posts: 1 });
    expect(
      (await run({ ...seen, status: "issued", updated_at: "2026-12-01T10:00:00Z" })).posts,
    ).toBe(1);
  });
  it.each([
    { order_count: 2 },
    { net_millimes: 1 },
    { vat_millimes: 1 },
    { stamp_millimes: 1 },
    { total_millimes: 1 },
    { updated_at: "2026-11-30T22:59:00Z" },
  ])("changed %j: refused, nothing sent", async (change) => {
    expect(await run({ ...seen, ...change })).toEqual({
      answer: { status: "refused", refusal: "changed" },
      posts: 0,
    });
  });
  it("a draft that cannot be read is not issued", async () => {
    expect(await run(null, 503)).toEqual({ answer: { status: "unavailable" }, posts: 0 });
    expect(await run(null, 404)).toEqual({
      answer: { status: "refused", refusal: "notFound" },
      posts: 0,
    });
  });
});
