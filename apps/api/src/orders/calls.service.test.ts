import { describe, expect, it, vi } from "vitest";
import { Keys } from "../auth/crypto.ts";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { NotSentError } from "../mail/not-sent.ts";
import { CallBridge, type CallRequest, FakeCallBridge } from "./call-bridge.ts";
import { MaskedCallService } from "./calls.service.ts";

// SUI-08: what the service does with each answer of the provider. The window, the limit and the numbers are the database's (int/masked-calls).

const ROW = {
  id: "11111111-2222-4333-8444-555555555555",
  requested_at: "2026-12-01T10:00:00.000Z",
  from: "+21620555000",
  to: "+21657000001",
};
const actor = { userId: "u", accountId: "u", role: "individual" } as unknown as Actor;

class Bridge extends CallBridge {
  readonly requests: CallRequest[] = [];
  signal?: AbortSignal;
  constructor(private readonly answer: () => Promise<void> = async () => {}) {
    super();
  }
  override connect(request: CallRequest, signal: AbortSignal) {
    this.signal = signal;
    this.requests.push(request);
    return this.answer();
  }
}

/** A database that answers `start` to the first statement and records the state written after. */
function make(
  bridge: CallBridge | null,
  start: unknown = ROW,
  opts: { stateFails?: boolean } = {},
) {
  const states: unknown[] = [];
  let n = 0;
  const db = {
    withActor: vi.fn(async (_actor: Actor, run: (tx: unknown) => Promise<unknown>) => {
      n += 1;
      if (n > 1 && opts.stateFails) throw new Error("connection lost");
      return run({
        execute: async (statement: { queryChunks: unknown[] }) => {
          if (n > 1) states.push(statement.queryChunks);
          return { rows: [{ r: start }] };
        },
      });
    }),
  } as unknown as Db;
  const limiter = { hit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })) };
  const service = new MaskedCallService(
    db,
    { limiter: limiter as never, keys: new Keys("s".repeat(40)) },
    bridge,
    () => new Date("2026-12-01T10:00:00.000Z"),
    20,
  );
  const state = () => JSON.stringify(states);
  return { service, db, limiter, state };
}
const call = (s: MaskedCallService) => s.callDriver(actor, "o1", "key-1");
const failure = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (error: unknown) => error,
  );
  expect(e).toBeInstanceOf(ApiError);
  return { code: (e as ApiError).code, fields: (e as ApiError).fields };
};

describe("SUI-08 the call service", () => {
  it("SUI-08 rings through the provider and answers the id and the time, never a phone", async () => {
    const bridge = new Bridge();
    const { service, state } = make(bridge);
    expect(await call(service)).toEqual({ id: ROW.id, requested_at: ROW.requested_at });
    expect(bridge.requests).toEqual([
      { from: ROW.from, to: ROW.to, reference: ROW.id, maxSeconds: 600 },
    ]);
    expect(state()).toContain("started");
  });

  it("SUI-08 NotSentError: failed, 503 callNotStarted", async () => {
    const { service, state } = make(new Bridge(async () => Promise.reject(new NotSentError("x"))));
    expect(await failure(call(service))).toEqual({
      code: "PROVIDER_UNAVAILABLE",
      fields: [{ name: "call", reason: "callNotStarted" }],
    });
    expect(state()).toContain("failed");
  });

  it("SUI-08 any other error, and no answer in time: unknown, 503 callUnknown, nothing of the error logged", async () => {
    for (const bridge of [
      new Bridge(async () => Promise.reject(new Error(`boom ${ROW.to}`))),
      new Bridge(() => new Promise<void>(() => {})),
    ]) {
      const written: string[] = [];
      const out = vi
        .spyOn(process.stdout, "write")
        .mockImplementation((c) => !!written.push(`${c}`));
      const err = vi
        .spyOn(process.stderr, "write")
        .mockImplementation((c) => !!written.push(`${c}`));
      try {
        const { service, state } = make(bridge);
        expect(await failure(call(service))).toEqual({
          code: "PROVIDER_UNAVAILABLE",
          fields: [{ name: "call", reason: "callUnknown" }],
        });
        expect(state()).toContain("unknown");
      } finally {
        out.mockRestore();
        err.mockRestore();
      }
      expect(written.join("")).toContain("call");
      expect(written.join("")).not.toContain(ROW.to);
      expect(written.join("")).not.toContain(ROW.from);
    }
  });

  it("SUI-08 the provider's request is aborted at the time limit, and only then", async () => {
    const slow = new Bridge(() => new Promise<void>(() => {}));
    await failure(call(make(slow).service));
    expect(slow.signal?.aborted).toBe(true);
    const quick = new Bridge();
    await call(make(quick).service);
    expect(quick.signal?.aborted).toBe(false);
  });

  it("SUI-08 a state that cannot be written does not undo a call that started", async () => {
    const { service } = make(new Bridge(), ROW, { stateFails: true });
    expect(await call(service)).toEqual({ id: ROW.id, requested_at: ROW.requested_at });
  });

  it("SUI-08 the same key finds its call: nobody is rung again", async () => {
    const bridge = new Bridge();
    const prior = (state: string) => ({ prior: state, id: ROW.id, requested_at: ROW.requested_at });
    expect(await call(make(bridge, prior("started")).service)).toEqual({
      id: ROW.id,
      requested_at: ROW.requested_at,
    });
    for (const s of ["requested", "unknown"])
      expect((await failure(call(make(bridge, prior(s)).service))).fields).toEqual([
        { name: "call", reason: "callUnknown" },
      ]);
    expect(bridge.requests).toEqual([]);
  });

  it("SUI-08 a refusal of the database is 409 on `call`, and nobody is rung", async () => {
    const bridge = new Bridge();
    const { service } = make(bridge, { refused: "callLimit" });
    expect(await failure(call(service))).toEqual({
      code: "STATE_CONFLICT",
      fields: [{ name: "call", reason: "callLimit" }],
    });
    expect(bridge.requests).toEqual([]);
  });

  it("SUI-08 the fake provider logs masked numbers only", async () => {
    const written: string[] = [];
    const out = vi.spyOn(process.stdout, "write").mockImplementation((c) => !!written.push(`${c}`));
    try {
      const fake: CallBridge = new FakeCallBridge();
      await fake.connect(
        { from: ROW.from, to: ROW.to, reference: ROW.id, maxSeconds: 600 },
        new AbortController().signal,
      );
    } finally {
      out.mockRestore();
    }
    expect(written.join("")).toContain("call from");
    expect(written.join("")).not.toContain(ROW.from);
    expect(written.join("")).not.toContain(ROW.to);
    expect(written.join("")).not.toContain("555000");
    expect(written.join("")).not.toContain("000001");
  });
});
