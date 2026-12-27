import { describe, expect, it, vi } from "vitest";
import { Logger } from "@nestjs/common";
import { createServer, type AddressInfo } from "node:net";
import pg from "pg";
import { createRedis } from "../auth/redis.ts";
import { BUSY_FIELDS, ApiError } from "./errors.ts";
import { ErrorFilter, describe as describeError, safeMessage } from "./error.filter.ts";

describe("describe (what the logs may say about an unknown error)", () => {
  it("gives the class, the Postgres code and the constraint, found down the cause chain", () => {
    const pg = Object.assign(
      new Error("duplicate key value violates unique constraint (+21620111001)"),
      {
        code: "23505",
        constraint: "accounts_phone_key",
      },
    );
    const wrapped = new Error(
      "Failed query: insert into core.accounts values ($1) params: +21620111001, $argon2id$v=19",
      {
        cause: pg,
      },
    );
    expect(describeError(wrapped)).toBe("Error pg=23505 constraint=accounts_phone_key");
  });

  it("never carries the message, the stack, the SQL or a parameter", () => {
    const e = Object.assign(new TypeError("secret +21620111001 $argon2id$v=19$m=19456"), {
      query: "insert into core.accounts",
      params: ["+21620111001"],
    });
    const out = describeError(e);
    expect(out).toBe("TypeError");
    expect(out).not.toMatch(/\+216|argon2|insert/i);
  });

  it("ignores a code that is not a Postgres code and a constraint that is not a name", () => {
    expect(
      describeError(Object.assign(new Error("x"), { code: "ECONNRESET", constraint: "a b; drop" })),
    ).toBe("Error");
    expect(describeError("a string with +21620111001")).toBe("string");
    expect(describeError(null)).toBe("object");
  });
});

describe("safeMessage (the message the 5xx line of the log may carry, S7)", () => {
  it("keeps the words of an error of our own and removes a phone, an e-mail address and the rest of a long text", () => {
    const text = `the provider failed for +216 20 111 001 and client.test@example.com ${"x".repeat(400)}`;
    const out = safeMessage(new Error(text))!;
    expect(out).toContain("the provider failed for [removed] and [removed]");
    expect(out).not.toMatch(/216|example\.com/);
    expect(out.length).toBeLessThanOrEqual(200);
  });

  it("GH-682: reads a long message in linear time, and removes all the text joined to an address, however long", () => {
    // quadratic work would outlast the test by far
    for (const c of ["a", "@", "a@", "a.", "1 "])
      expect(safeMessage(new Error(c.repeat(1_000_000 / c.length)))!.length).toBeLessThanOrEqual(
        200,
      );
    const url = `https://mail.example/v1/send?name=Foulen%20BenFoulen&note=${"b".repeat(80)}&to=foulen@example.tn`;
    expect(safeMessage(new Error(`GET ${url} failed`))).toBe("GET [removed] failed");
    // a phone number written with spaces that touches the address leaves no digit behind
    for (const joined of ["20 111 001/foulen@example.tn", "phone=20 111 001&to=foulen@example.tn"])
      expect(safeMessage(new Error(`notify ${joined}`))).not.toMatch(/\d|foulen|example/);
    expect(safeMessage(new Error("foulen@example1234567.1 9"))).toBe("[removed]");
    expect(safeMessage(new Error("a@b@example.tn, 20111001@example.tn"))).toBe(
      "[removed], [removed]",
    );
  });

  it("is nothing for a database error: no SQL, no parameter, no value of a row", () => {
    const pg = Object.assign(new Error('invalid input syntax for type uuid: "+21620111001"'), {
      code: "22P02",
    });
    expect(safeMessage(pg)).toBeUndefined();
    expect(
      safeMessage(
        new Error("Failed query: insert into core.accounts ... params: +21620111001", {
          cause: pg,
        }),
      ),
    ).toBeUndefined();
    expect(safeMessage(new Error("Failed query: select 1"))).toBeUndefined();
  });

  it("is nothing for what is not an Error", () => {
    expect(safeMessage("a string with +21620111001")).toBeUndefined();
    expect(safeMessage(null)).toBeUndefined();
  });
});

describe("GH-22 RV-22: a database error that reaches the client is a 500 with a trace_id and no table or constraint name", () => {
  const cases: Array<[string, string, string]> = [
    [
      "23514",
      "orders_pickup_slot",
      'new row for relation "orders" violates check constraint "orders_pickup_slot"',
    ],
    [
      "23505",
      "orders_tracking_number_key",
      'duplicate key value violates unique constraint "orders_tracking_number_key"',
    ],
    [
      "23503",
      "orders_departure_zone_id_fkey",
      'insert or update on table "orders" violates foreign key constraint "orders_departure_zone_id_fkey"',
    ],
  ];
  for (const [code, constraint, message] of cases) {
    it(`${code} (${constraint})`, () => {
      const pg = Object.assign(new Error(message), {
        code,
        constraint,
        table: "orders",
        detail: "Key (sender_phone)=(+21620111001) is not present",
      });
      const error = new Error("Failed query: insert into core.orders ... params: +21620111001", {
        cause: pg,
      });
      const sent: { status?: number; body?: unknown } = {};
      const reply = {
        header: vi.fn(),
        status(n: number) {
          sent.status = n;
          return this;
        },
        send(b: unknown) {
          sent.body = b;
          return this;
        },
      };
      const host = {
        switchToHttp: () => ({
          getRequest: () => ({ method: "POST", url: "/v1/orders", id: "trace-1", headers: {} }),
          getResponse: () => reply,
        }),
      };
      const log = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
      new ErrorFilter().catch(error, host as never);
      const text = JSON.stringify(sent.body);
      expect(sent.status).toBe(500);
      expect(sent.body).toMatchObject({ error: { code: "INTERNAL_ERROR", trace_id: "trace-1" } });
      for (const secret of [
        constraint,
        "orders",
        "core.",
        "violates",
        "+216",
        "sender_phone",
        code,
      ])
        expect(text, secret).not.toContain(secret);
      // the log may name the Postgres code and the constraint (never the message or a parameter)
      expect(String(log.mock.calls[0]?.[0])).toContain(`pg=${code}`);
      expect(String(log.mock.calls[0]?.[0])).not.toMatch(/\+216|insert into/);
      log.mockRestore();
    });
  }
});

describe("#139: busy database (55P03 lock not given in time, 40P01 deadlock left after its retry) and 57014", () => {
  const run = (code: string, operationId = "createOrder", thrown?: unknown) => {
    const pg = Object.assign(new Error("canceling statement due to lock timeout +21620111001"), {
      code,
    });
    const error =
      thrown ??
      new Error("Failed query: update core.orders ... params: +21620111001", {
        cause: pg,
      });
    const sent: { status?: number; body?: unknown } = {};
    const reply = {
      header: vi.fn(),
      status(n: number) {
        sent.status = n;
        return this;
      },
      send(b: unknown) {
        sent.body = b;
        return this;
      },
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({
          method: "POST",
          url: "/v1/orders",
          id: "trace-9",
          headers: {},
          operation: { operationId },
        }),
        getResponse: () => reply,
      }),
    };
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const err = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    new ErrorFilter().catch(error, host as never);
    const logs = {
      warn: warn.mock.calls.map((c) => String(c[0])),
      error: err.mock.calls.map((c) => String(c[0])),
    };
    warn.mockRestore();
    err.mockRestore();
    return { sent, logs };
  };

  for (const code of ["55P03", "40P01"])
    it(`${code}: 409 STATE_CONFLICT, field request, reason busy; one log line with the operation, no SQL or value`, () => {
      const { sent, logs } = run(code);
      expect(sent.status).toBe(409);
      expect(sent.body).toMatchObject({
        error: {
          code: "STATE_CONFLICT",
          fields: [{ name: "request", reason: "busy" }],
          trace_id: "trace-9",
        },
      });
      expect(logs.warn).toHaveLength(1);
      expect(JSON.parse(logs.warn[0]!)).toEqual({
        event: "db_busy",
        code,
        operation: "createOrder",
        trace_id: "trace-9",
      });
      expect(logs.warn[0]).not.toMatch(/\+216|update|timeout/);
    });

  it("#193: an ApiError carrying BUSY_FIELDS (keyed wait, ScopeTaken) is serialized with exactly the field request/busy", () => {
    const { sent } = run("none", "createOrder", new ApiError("STATE_CONFLICT", BUSY_FIELDS));
    expect(sent.status).toBe(409);
    const error = (sent.body as { error: { code: string; fields: unknown } }).error;
    expect(error.code).toBe("STATE_CONFLICT");
    expect(error.fields).toEqual([{ name: "request", reason: "busy" }]);
  });

  it("#193: BUSY_FIELDS cannot be edited by a caller", () => {
    expect(Object.isFrozen(BUSY_FIELDS)).toBe(true);
    expect(Object.isFrozen(BUSY_FIELDS[0])).toBe(true);
  });

  it("57014: a 500, logged with the operation and the code, no SQL or value", () => {
    const { sent, logs } = run("57014", "listOrders");
    expect(sent.status).toBe(500);
    expect(logs.error[0]).toContain("op=listOrders");
    expect(logs.error[0]).toContain("pg=57014");
    expect(logs.error[0]).not.toMatch(/\+216|update core/);
  });
});

describe("T59: a lost Redis is 503 PROVIDER_UNAVAILABLE with Retry-After, and nothing else is", () => {
  /** A port nothing listens on. */
  async function closedPort(): Promise<number> {
    const s = createServer();
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    const { port } = s.address() as AddressInfo;
    await new Promise((resolve) => s.close(resolve));
    return port;
  }

  function answer(error: unknown) {
    const sent: { status?: number; headers: Record<string, string>; body?: unknown } = {
      headers: {},
    };
    const reply = {
      header: (name: string, value: string) => ((sent.headers[name] = value), reply),
      status: (status: number) => ((sent.status = status), reply),
      send: (body: unknown) => ((sent.body = body), reply),
    };
    const req = {
      id: "trace-1",
      method: "GET",
      headers: {},
      routeOptions: { url: "/v1/me" },
      operation: { operationId: "getMe" },
    };
    new ErrorFilter().catch(error, {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => reply }),
    } as never);
    return sent;
  }

  it("answers 503 with one warn line: the operation and the trace id, no key and no value", async () => {
    const redis = createRedis(`redis://127.0.0.1:${await closedPort()}`);
    redis.on("error", () => undefined);
    const error = await redis.get("sess:a-secret-key").catch((e: unknown) => e);
    redis.disconnect();
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const fail = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    try {
      const sent = answer(error);
      expect(sent.status).toBe(503);
      expect(sent.headers["Retry-After"]).toBe("5");
      expect(sent.body).toMatchObject({
        error: { code: "PROVIDER_UNAVAILABLE", fields: [], trace_id: "trace-1" },
      });
      expect(warn.mock.calls.map((c) => c[0])).toEqual([
        JSON.stringify({ event: "redis_unavailable", operation: "getMe", trace_id: "trace-1" }),
      ]);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      fail.mockRestore();
    }
  });

  it("a PostgreSQL that refuses the connection stays a 500", async () => {
    const db = new pg.Client({
      connectionString: `postgres://x:x@127.0.0.1:${await closedPort()}/x`,
    });
    const error = await db.connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    const fail = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    try {
      const sent = answer(new Error("Failed query", { cause: error }));
      expect(sent.status).toBe(500);
      expect(sent.headers["Retry-After"]).toBeUndefined();
    } finally {
      fail.mockRestore();
    }
  });
});
