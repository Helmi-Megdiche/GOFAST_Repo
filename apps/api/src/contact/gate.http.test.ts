import { randomUUID } from "node:crypto";
import { request, type ClientRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Logger } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { PROVISIONAL } from "../provisional.ts";
import { FakeCaptcha } from "./captcha.ts";
import { contactOptions } from "./wiring.ts";

// #241: the limits before the body is read, through the real `contactOptions` (the gate the app runs, not a fake one). Only Redis is
// fake: its counters, or a Redis that is down. No request here reaches the service, so no database is needed.

const counters = new Map<string, number>();
let down = false;
const redis = {
  multi() {
    let key = "";
    const chain = {
      set: (k: string) => ((key = k), chain),
      incr: () => chain,
      pttl: () => chain,
      async exec() {
        if (down) throw new Error("Connection is closed.");
        const n = (counters.get(key) ?? 0) + 1;
        counters.set(key, n);
        return [
          [null, "OK"],
          [null, n],
          [null, 90_000],
        ];
      },
    };
    return chain;
  },
} as unknown as Redis;

let app: NestFastifyApplication;
let port: number;

beforeAll(async () => {
  app = await createApp(
    { trustProxy: false },
    contactOptions({
      db: {} as Db,
      redis,
      authSecret: "s".repeat(40),
      altchaHmacKey: "h".repeat(40),
      files: new MemoryFileStore(),
      captcha: new FakeCaptcha(),
    }),
  );
  await app.listen(0, "127.0.0.1");
  port = (app.getHttpServer().address() as AddressInfo).port;
});
afterAll(async () => {
  await app?.close();
});
beforeEach(() => {
  counters.clear();
  down = false;
});

const BOUNDARY = "----gate";
const START = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n%PDF-`;
const held: ClientRequest[] = [];
/** A POST that sends the start of a body announced as 6 MB and waits: an answer to it was made without reading the body. */
function open(localAddress?: string) {
  const req = request({
    host: "127.0.0.1",
    port,
    path: "/v1/contact-requests",
    method: "POST",
    localAddress,
    headers: {
      "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
      "content-length": String(6 * 1024 * 1024),
      "idempotency-key": randomUUID(),
    },
  });
  const res = new Promise<{ status: number; code: string; retryAfter?: string }>(
    (resolve, reject) => {
      req.on("response", (r: IncomingMessage) => {
        let body = "";
        r.on("data", (c) => (body += c));
        r.on("end", () =>
          resolve({
            status: r.statusCode ?? 0,
            code: JSON.parse(body).error.code,
            retryAfter: r.headers["retry-after"],
          }),
        );
      });
      req.on("error", reject);
    },
  );
  res.catch(() => undefined);
  req.write(START);
  held.push(req);
  return { req, res };
}
const inFlight = () => app.getHttpAdapter().getInstance().multipartControl.inFlight();
async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}
/** After each test, also a failed one: no held body is left behind. */
const release = async () => {
  for (const r of held.splice(0)) r.destroy();
  await until(() => inFlight() === 0);
};
afterEach(release);

describe("#241: the per-IP limits of the contact form, as the app wires them", () => {
  it("over the gate's count the POST is 429 before its body is read", async () => {
    const { limit } = PROVISIONAL.multipartReadsPerIp;
    open();
    await until(() => inFlight() === 1);
    // the address has made all its other requests of the window
    for (const key of counters.keys()) counters.set(key, limit);
    expect(await open().res).toEqual({
      status: 429,
      code: "TOO_MANY_ATTEMPTS",
      retryAfter: "90",
    });
  });

  it("one address holds 4 of the slots at most: its 5th is 429 before it is read, another address passes", async () => {
    expect(PROVISIONAL.contactReadsMaxInFlightPerIp).toBe(4);
    for (let i = 0; i < 4; i += 1) open();
    await until(() => inFlight() === 4);
    expect(await open().res).toMatchObject({ status: 429, code: "TOO_MANY_ATTEMPTS" });
    expect(inFlight()).toBe(4);
    open("127.0.0.2");
    await until(() => inFlight() === 5);
  });

  it("a gate that cannot count is 503 before the body is read, with one log line and no IP in it", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      down = true;
      expect(await open().res).toMatchObject({ status: 503, code: "PROVIDER_UNAVAILABLE" });
      expect(inFlight()).toBe(0);
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(lines).toEqual(["multipart gate unavailable: createContactRequest"]);
    } finally {
      warn.mockRestore();
    }
  });
});
