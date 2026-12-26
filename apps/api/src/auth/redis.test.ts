import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createRedis, isRedisLost, type Redis } from "./redis.ts";

// T59: what tells a lost Redis from everything else. A stand-in server speaks just enough RESP to make ioredis give each error.

/** What the stand-in does with a command: a raw RESP reply, or `die` to cut the connection. */
let behaviour: (command: string) => string | "die" = () => "+OK\r\n";
let server: Server;
let url: string;
const sockets = new Set<Socket>();
const clients: Redis[] = [];

/** Starts a stand-in that answers each command with `reply(name)`. */
async function standIn(reply: (command: string) => string | "die", onDie?: () => void) {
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
        if (name === "info") socket.write("$9\r\nloading:0\r\n");
        else if (name === "client") socket.write("+OK\r\n");
        else {
          const answer = reply(name);
          if (answer === "die") {
            onDie?.();
            return void socket.destroy();
          }
          socket.write(answer);
        }
      }
    });
  });
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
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

const client = (at = url) => {
  const redis = createRedis(at);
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
    const { retryStrategy, connectTimeout } = client().options;
    for (const times of [1, 5, 20, 1000]) expect(retryStrategy!(times)).toBeLessThanOrEqual(1000);
    expect(connectTimeout).toBeLessThanOrEqual(2000);
  });
});
