import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import pg from "pg";
import { Logger } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createRedis, isRedisLost, type Redis } from "./redis.ts";

// T59: what tells a lost Redis from everything else. A stand-in server speaks just enough RESP to make ioredis give each error.

/** What the stand-in does with a command: a raw RESP reply, `die` to cut the connection, `hang` to answer nothing, or a slow reply. */
type Reply = string | "die" | "hang" | { after: number; reply: string };
let behaviour: (command: string) => Reply = () => "+OK\r\n";
let server: Server;
let url: string;
const sockets = new Set<Socket>();
const clients: Redis[] = [];

/** Starts a stand-in that answers each command with `reply(name)`. */
async function standIn(reply: (command: string) => Reply, onDie?: () => void, port = 0) {
  const s = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("data", (data) => {
      // One RESP array per command: `*n`, `$len`, the name, ... (no argument here holds a CRLF).
      const parts = data.toString().split("\r\n");
      for (let i = 0; i < parts.length;) {
        if (!parts[i]?.startsWith("*")) break;
        const count = Number(parts[i]!.slice(1));
        const name = parts[i + 2]!.toLowerCase();
        i += 1 + count * 2;
        const answer = reply(name);
        if (answer === "hang") return;
        if (name === "info") socket.write("$9\r\nloading:0\r\n");
        else if (name === "client") socket.write("+OK\r\n");
        else {
          if (answer === "die") {
            onDie?.();
            return void socket.destroy();
          }
          if (typeof answer === "string") socket.write(answer);
          else setTimeout(() => socket.write(answer.reply), answer.after);
        }
      }
    });
  });
  await new Promise<void>((resolve) => s.listen(port, "127.0.0.1", resolve));
  return { server: s, url: `redis://127.0.0.1:${(s.address() as AddressInfo).port}` };
}
beforeAll(async () => {
  ({ server, url } = await standIn((name) => behaviour(name)));
});
afterEach(() => {
  behaviour = () => "+OK\r\n";
  for (const c of clients.splice(0)) c.disconnect();
});
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((resolve) => server.close(resolve));
});

const client = (at = url, name?: "live") => {
  const redis = createRedis(at, name);
  redis.on("error", () => undefined);
  clients.push(redis);
  return redis;
};
const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error,
  );
/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address() as AddressInfo;
  await new Promise((resolve) => s.close(resolve));
  return port;
}

describe("isRedisLost: the errors of a Redis that is not there", () => {
  it("nothing listens: the command ends with the retry limit", async () => {
    const error = await failureOf(client(`redis://127.0.0.1:${await closedPort()}`).get("k"));
    expect((error as Error).name).toBe("MaxRetriesPerRequestError");
    expect(isRedisLost(error)).toBe(true);
  });

  it("the client has ended: the connection is closed", async () => {
    const redis = client();
    await redis.ping();
    redis.disconnect();
    await new Promise((resolve) => redis.once("end", resolve));
    const error = await failureOf(redis.get("k"));
    expect((error as Error).message).toBe("Connection is closed.");
    expect(isRedisLost(error)).toBe(true);
  });

  it("the connection dies in the middle of a MULTI", async () => {
    const redis = client();
    await redis.ping();
    behaviour = (name) => (name === "multi" ? "+OK\r\n" : "die");
    const error = await failureOf(redis.multi().incr("k").pttl("k").exec());
    expect(isRedisLost(error)).toBe(true);
  });

  it("the connection dies in the middle of an EVAL", async () => {
    // Its own server: Redis goes away while the script runs and does not come back.
    const gone = await standIn(
      (name) => (name === "eval" ? "die" : "+OK\r\n"),
      () => gone.server.close(),
    );
    const redis = client(gone.url);
    await redis.ping();
    const error = await failureOf(redis.eval("return 1", 0));
    expect(isRedisLost(error)).toBe(true);
  });

  it("Redis starting (LOADING), alone or behind an EXECABORT", async () => {
    const redis = client();
    await redis.ping();
    const loading = "-LOADING Redis is loading the dataset in memory\r\n";
    behaviour = () => loading;
    expect(isRedisLost(await failureOf(redis.get("k")))).toBe(true);
    behaviour = (name) =>
      name === "multi"
        ? "+OK\r\n"
        : name === "exec"
          ? "-EXECABORT Transaction discarded because of previous errors.\r\n"
          : loading;
    expect(isRedisLost(await failureOf(redis.multi().incr("k").exec()))).toBe(true);
  });

  it("is found down the cause chain", async () => {
    const error = await failureOf(client(`redis://127.0.0.1:${await closedPort()}`).get("k"));
    expect(isRedisLost(new Error("wrapped", { cause: new Error("again", { cause: error }) }))).toBe(
      true,
    );
  });
});

describe("isRedisLost: everything else", () => {
  it("a wrong command or a script error is not a lost Redis", async () => {
    const redis = client();
    await redis.ping();
    behaviour = () => "-ERR Error running script\r\n";
    expect(isRedisLost(await failureOf(redis.eval("x", 0)))).toBe(false);
    behaviour = () => "-WRONGTYPE Operation against a key holding the wrong kind of value\r\n";
    expect(isRedisLost(await failureOf(redis.get("k")))).toBe(false);
  });

  it("PostgreSQL refusing the connection is not Redis", async () => {
    const db = new pg.Client({
      connectionString: `postgres://x:x@127.0.0.1:${await closedPort()}/x`,
    });
    const error = await failureOf(db.connect());
    expect((error as { code?: string }).code).toBe("ECONNREFUSED");
    expect(isRedisLost(error)).toBe(false);
    expect(isRedisLost(new Error("Failed query", { cause: error }))).toBe(false);
  });

  it("the same words from another source are not Redis", () => {
    expect(isRedisLost(new Error("Connection is closed."))).toBe(false);
    expect(isRedisLost(Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }))).toBe(false);
    expect(isRedisLost(null)).toBe(false);
    expect(isRedisLost("Connection is closed.")).toBe(false);
  });
});

describe("createRedis: a command fails soon enough for the caller to hear the 503", () => {
  it("keeps the wait between two reconnections at 1 s at most, however long the outage", () => {
    // ioredis's own default grows to 5 s: a command then fails after about 15 s, past the 10 s a web client waits.
    const { retryStrategy, connectTimeout, commandTimeout } = client().options;
    for (const times of [1, 5, 20, 1000]) expect(retryStrategy!(times)).toBeLessThanOrEqual(1000);
    expect(connectTimeout).toBeLessThanOrEqual(2000);
    // Whatever the tries come to.
    expect(commandTimeout).toBeLessThanOrEqual(5000);
  });
});

describe("T59: a Redis that hangs without closing its connections", () => {
  // Real timers: the limits are ioredis's own, on real sockets.
  it("a command, a script and a MULTI give up as a lost Redis, and the client works again after it", async () => {
    const redis = client();
    await redis.ping();
    behaviour = () => "hang";
    const errors = await Promise.all([
      failureOf(redis.get("k")),
      failureOf(redis.eval("return 1", 0)),
      failureOf(redis.multi().incr("k").exec()),
    ]);
    expect(errors.map(isRedisLost)).toEqual([true, true, true]);
    // Asked while it already hangs: the same limit.
    expect(isRedisLost(await failureOf(redis.get("k")))).toBe(true);
    behaviour = () => "+OK\r\n";
    await vi.waitFor(async () => expect(await redis.get("k")).toBe("OK"), { timeout: 20_000 });
  }, 50_000);

  it("a Redis that is only slow runs each command once, and the caller gets that answer", async () => {
    // Cut and sent again, a one-shot command (GETDEL of a code, SET NX, INCR) would run twice and answer "already used".
    const redis = client();
    await redis.ping();
    let runs = 0;
    behaviour = (name) => {
      if (name !== "getdel") return "+OK\r\n";
      runs++;
      return { after: 3500, reply: runs === 1 ? "$5\r\nproof\r\n" : "$-1\r\n" };
    };
    expect(await redis.getdel("k")).toBe("proof");
    expect(runs).toBe(1);
  }, 20_000);

  it("a command in flight when the connection dies is not sent again", async () => {
    const redis = client();
    await redis.ping();
    const seen: string[] = [];
    behaviour = (name) => {
      seen.push(name);
      return name === "getdel" ? "die" : "+OK\r\n";
    };
    expect(isRedisLost(await failureOf(redis.getdel("k")))).toBe(true);
    expect(await redis.ping()).toBe("OK");
    expect(seen.filter((name) => name === "getdel")).toHaveLength(1);
  }, 20_000);

  it("the live connection subscribes again when it is cut while it was subscribing again", async () => {
    let asked = 0;
    behaviour = (name) => {
      if (name !== "subscribe") return "+OK\r\n";
      // The first one works, the second dies with its connection.
      return ++asked === 2 ? "die" : "*3\r\n$9\r\nsubscribe\r\n$1\r\nc\r\n:1\r\n";
    };
    const sub = client(url, "live");
    await sub.subscribe("c");
    sub.disconnect(true);
    await vi.waitFor(() => expect(asked).toBe(3), { timeout: 10_000 });
  }, 20_000);

  it("the live connection subscribes again after a Redis that was cut at that moment and stayed away", async () => {
    let asked = 0;
    const answer = (name: string): Reply => {
      if (name !== "subscribe") return "+OK\r\n";
      return ++asked === 2 ? "die" : "*3\r\n$9\r\nsubscribe\r\n$1\r\nc\r\n:1\r\n";
    };
    const first = await standIn(answer, () => void first.server.close());
    const sub = client(first.url, "live");
    await sub.subscribe("c");
    sub.disconnect(true);
    await vi.waitFor(() => expect(asked).toBe(2), { timeout: 10_000 });
    // Past the three tries after which the main connection gives up its commands.
    const tries = vi.fn();
    sub.on("reconnecting", tries);
    await vi.waitFor(() => expect(tries.mock.calls.length).toBeGreaterThan(5), { timeout: 10_000 });

    const back = await standIn(answer, undefined, Number(new URL(first.url).port));
    await vi.waitFor(() => expect(asked).toBe(3), { timeout: 10_000 });
    back.server.close();
  }, 30_000);

  it("a subscribed connection that hears nothing stays open", async () => {
    // No command waits for a reply, so silence is normal: the live channel can be quiet for hours.
    const { socketTimeout, commandTimeout } = client().options;
    behaviour = (name) =>
      name === "subscribe" ? "*3\r\n$9\r\nsubscribe\r\n$1\r\nc\r\n:1\r\n" : "+OK\r\n";
    const sub = client(url, "live");
    await sub.subscribe("c");
    const closed = vi.fn();
    sub.on("close", closed);
    await new Promise((r) => setTimeout(r, Math.max(socketTimeout!, commandTimeout!) + 500));
    expect(closed).not.toHaveBeenCalled();
  }, 20_000);
});

describe("T59: one log line per outage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("says once that Redis is lost, whatever the number of tries, and once that it is back", async () => {
    const lines: string[] = [];
    const keep = (line: unknown) => void lines.push(String(line));
    vi.spyOn(Logger.prototype, "warn").mockImplementation(keep);
    vi.spyOn(Logger.prototype, "log").mockImplementation(keep);
    const console_ = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const events = () => lines.map((l) => JSON.parse(l));

    const port = await closedPort();
    const redis = createRedis(`redis://127.0.0.1:${port}`, "live");
    clients.push(redis);
    const tries = vi.fn();
    redis.on("reconnecting", tries);
    await vi.waitFor(() => expect(tries.mock.calls.length).toBeGreaterThan(4), { timeout: 10_000 });
    const lost = { event: "redis_lost", connection: "live", cause: "ECONNREFUSED" };
    expect(events()).toEqual([lost]);

    const back = await standIn(() => "+OK\r\n", undefined, port);
    await vi.waitFor(() => expect(redis.status).toBe("ready"), { timeout: 10_000 });
    expect(events()).toEqual([lost, { event: "redis_back", connection: "live" }]);
    // Without a listener ioredis writes each failed try itself.
    expect(console_).not.toHaveBeenCalled();
    redis.disconnect();
    back.server.close();
  }, 30_000);
});
