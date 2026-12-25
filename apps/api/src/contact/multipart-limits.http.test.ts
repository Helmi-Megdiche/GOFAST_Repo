import { request, type ClientRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { ClaimAttachmentsController } from "../claims/attachments.controller.ts";
import { ClaimAttachmentsService } from "../claims/attachments.service.ts";
import { DriverApplicationsController } from "../driver-applications/driver-applications.controller.ts";
import { DriverApplicationsService } from "../driver-applications/driver-applications.service.ts";
import { ApiError } from "../http/errors.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { MULTIPART_IP_GATE } from "../http/tokens.ts";
import { PROVISIONAL } from "../provisional.ts";
import { FakeCaptcha } from "./captcha.ts";
import { ContactController } from "./contact.controller.ts";
import { type ContactRow, ContactService } from "./contact.service.ts";
import { fileOf, multipartForm } from "./multipart-form.ts";

// GH-27 review S1: the limits that apply BEFORE a multipart body is read, over a real socket (a partial body cannot be injected). Small
// caps are passed through `options.multipart`; the values in PROVISIONAL are the ones the app runs with.

const SLOTS = 2;
const CLAIM_SLOTS = 3;
const DEADLINE_MS = 400;
const GATE_LIMIT = 6;
const rows: ContactRow[] = [];
const gateHits = new Map<string, number>();
let gateOn = false; // only the gate's own test counts
let app: NestFastifyApplication;
let port: number;

beforeAll(async () => {
  const service = new ContactService({
    port: {
      async create(row) {
        rows.push(row);
        return { ref: "T-0001", receivedAt: new Date("2026-12-14T10:00:00Z") };
      },
    },
    files: new MemoryFileStore(),
    captcha: new FakeCaptcha(),
    ceiling: { check: async () => undefined },
    limiter: { hit: async () => ({ allowed: true, retryAfterMs: 0 }), undo: async () => undefined },
    mac: (s, v) => `${s}:${v}`,
  });
  app = await createApp(
    { trustProxy: false },
    {
      controllers: [ContactController, ClaimAttachmentsController, DriverApplicationsController],
      providers: [
        { provide: ContactService, useValue: service },
        // No session here: a claim upload that is read is then answered 401, never reaching the service.
        { provide: ClaimAttachmentsService, useValue: {} },
        {
          // A stub: the token "refused" is refused, any other stores.
          provide: DriverApplicationsService,
          useValue: {
            async addDocument(input: { upload_token: string }) {
              if (input.upload_token === "refused")
                throw new ApiError("RULE_REFUSED", [{ name: "upload_token", reason: "expired" }]);
              return { kind: "cin", content_type: "application/pdf", size_bytes: 5 };
            },
          },
        },
        {
          // The gate counts per `x-test-client` (a header the real gate never reads: it uses req.ip). Only the test's ip is the same.
          provide: MULTIPART_IP_GATE,
          useValue: async (ip: string) => {
            if (!gateOn) return { allowed: true, retryAfterMs: 0 };
            const n = (gateHits.get(ip) ?? 0) + 1;
            gateHits.set(ip, n);
            return { allowed: n <= GATE_LIMIT, retryAfterMs: 90_000 };
          },
        },
      ],
      multipart: {
        maxInFlight: SLOTS,
        claimUploadsMaxInFlight: CLAIM_SLOTS,
        readDeadlineMs: DEADLINE_MS,
      },
    },
  );
  await app.listen(0, "127.0.0.1");
  port = (app.getHttpServer().address() as AddressInfo).port;
});
afterAll(async () => {
  await app?.close();
});

const control = () => app.getHttpAdapter().getInstance().multipartControl;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(10);
  }
}

const BOUNDARY = "----limits";
const head = (name: string) =>
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n`;
const headers = (extra: Record<string, string> = {}) => ({
  "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
  "idempotency-key": randomUUID(),
  ...extra,
});

type Sent = {
  req: ClientRequest;
  res: Promise<{ status: number; body: string; at: number; retryAfter?: string }>;
};
/**
 * A request that writes `firstChunk` and then waits: its body is never finished unless the test ends it. Another loopback address as
 * `localAddress` is another client for `req.ip`.
 */
function open(
  firstChunk: Buffer | string,
  extra: Record<string, string> = {},
  path = "/v1/contact-requests",
  localAddress?: string,
): Sent {
  const req = request({
    host: "127.0.0.1",
    port,
    path,
    method: "POST",
    headers: headers(extra),
    localAddress,
  });
  const res = new Promise<{ status: number; body: string; at: number; retryAfter?: string }>(
    (resolve, reject) => {
      req.on("response", (r: IncomingMessage) => {
        let body = "";
        r.on("data", (c) => (body += c));
        r.on("end", () =>
          resolve({
            status: r.statusCode ?? 0,
            body,
            at: Date.now(),
            retryAfter: r.headers["retry-after"],
          }),
        );
      });
      req.on("error", reject);
    },
  );
  res.catch(() => undefined); // a destroyed socket is an expected end in some tests
  req.write(firstChunk);
  return { req, res };
}
const whole = (form: { payload: Buffer; headers: Record<string, string> }) => {
  const s = open(form.payload, { "content-type": form.headers["content-type"]! });
  s.req.end();
  return s.res;
};
let seq = 0;
const goodForm = () =>
  multipartForm({
    type: "claim",
    name: "Salma Test",
    phone: "+21620111222",
    email: "salma@example.tn",
    message: "Bonjour",
    altcha: `ok-${(seq += 1)}`,
  });

describe("GH-27 S1: the values the app runs with", () => {
  it("the per-IP gate before reading is higher than the service's own limit (400-then-429 order holds)", () => {
    expect(PROVISIONAL.multipartReadsPerIp.limit).toBeGreaterThan(
      PROVISIONAL.contactRequestsPerIp.limit,
    );
    expect(PROVISIONAL.multipartMaxInFlight).toBeGreaterThanOrEqual(8);
    expect(PROVISIONAL.multipartMaxInFlight).toBeLessThanOrEqual(16);
    expect(PROVISIONAL.multipartReadDeadlineMs).toBe(60_000);
    expect(PROVISIONAL.claimUploadsMaxInFlight).toBe(8);
  });
});

describe("GH-27 S1 (a): a cap on multipart reads in flight", () => {
  it("the request over the cap is answered 429 at once, before its body is read; the slots come back", async () => {
    const holders = Array.from({ length: SLOTS }, () => open(head("name") + "x"));
    await until(() => control().inFlight() === SLOTS, "the slots are taken");

    // A body that would be 400 `tooLarge` if it were read (6 MB announced, the file part started): it answers 429 while the client
    // has written only a few bytes of it. A parser that read first could not answer before the body was in.
    const over = open(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-`,
      { "content-length": String(6 * 1024 * 1024) },
    );
    const r = await over.res;
    expect(r.status).toBe(429);
    expect(JSON.parse(r.body).error.code).toBe("TOO_MANY_ATTEMPTS");
    expect(control().inFlight()).toBe(SLOTS); // the refused one never held a slot
    expect(rows).toEqual([]);
    over.req.destroy();

    for (const h of holders) h.req.destroy();
    await until(() => control().inFlight() === 0, "slots released after the clients left");
  });

  it("the cap is a cap: a request is served again as soon as a slot is free", async () => {
    const holder = open(head("name") + "x");
    await until(() => control().inFlight() === 1, "one slot taken");
    expect((await whole(goodForm())).status).toBe(201); // the second slot
    holder.req.destroy();
    await until(() => control().inFlight() === 0, "slot released");
    expect((await whole(goodForm())).status).toBe(201);
    expect(control().inFlight()).toBe(0);
  });

  it("slots are released after a refusal (400), after a success (201) and after an abort", async () => {
    const bad = multipartForm({ type: "claim" }, [
      {
        filename: "a.bin",
        type: "application/octet-stream",
        bytes: fileOf(Buffer.from("x"), 6 * 1024 * 1024),
      },
    ]);
    for (let i = 0; i < SLOTS * 3; i += 1) {
      expect((await whole(bad)).status).toBe(400); // a refused body held a slot only while it was read
      expect((await whole(goodForm())).status).toBe(201);
    }
    await until(() => control().inFlight() === 0, "no slot left after errors and successes");

    const aborted = open(head("name") + "x");
    await until(() => control().inFlight() === 1, "a slot for the aborted request");
    aborted.req.destroy();
    await until(() => control().inFlight() === 0, "the aborted request gave its slot back");
  });
});

describe("GH-413: claim uploads have their own slots", () => {
  const PATH = "/v1/ticket-attachments";
  const claimUpload = () => {
    const form = multipartForm({}, [
      { filename: "a.pdf", type: "application/pdf", bytes: Buffer.from("%PDF-") },
    ]);
    const s = open(form.payload, { "content-type": form.headers["content-type"]! }, PATH);
    s.req.end();
    return s.res;
  };
  // the start of a file part, never finished
  const fileHead = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n%PDF-`;
  const claims = () => control().inFlight("createTicketAttachment");

  it("at their cap the next claim upload is 429 and the contact form is still answered", async () => {
    const holders = Array.from({ length: CLAIM_SLOTS }, () => open(fileHead, {}, PATH));
    await until(() => claims() === CLAIM_SLOTS, "the claim slots are taken");
    expect(control().inFlight()).toBe(0);
    expect((await claimUpload()).status).toBe(429);
    expect((await whole(goodForm())).status).toBe(201);
    for (const h of holders) h.req.destroy();
    await until(() => claims() === 0, "claim slots released");
  });

  it("with the shared slots full, a claim upload is still read", async () => {
    const holders = Array.from({ length: SLOTS }, () => open(head("name") + "x"));
    await until(() => control().inFlight() === SLOTS, "the shared slots are taken");
    expect(claims()).toBe(0);
    expect((await whole(goodForm())).status).toBe(429);
    expect((await claimUpload()).status).toBe(401); // read, then refused by the guard: no session
    for (const h of holders) h.req.destroy();
    await until(() => control().inFlight() === 0, "shared slots released");
  });
});

describe("GH-62: one address cannot hold every driver application upload slot", () => {
  const PATH = "/v1/driver-application-uploads/documents";
  const PER_IP = PROVISIONAL.driverApplicationUploadsMaxInFlightPerIp;
  const OTHER = "127.0.0.2";
  const slots = () => control().inFlight("addDriverApplicationDocument");
  const fileHead = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n%PDF-`;
  const hold = (from?: string) => open(fileHead, {}, PATH, from);
  const add = (token = "a".repeat(43), from?: string) => {
    const form = multipartForm({ upload_token: token, kind: "cin" }, [
      { filename: "a.pdf", type: "application/pdf", bytes: Buffer.from("%PDF-") },
    ]);
    const s = open(form.payload, { "content-type": form.headers["content-type"]! }, PATH, from);
    s.req.end();
    return s.res;
  };

  it("the values: the cap per address is under the total", () => {
    expect(PER_IP).toBe(3);
    expect(PROVISIONAL.driverApplicationUploadsMaxInFlight).toBe(8);
  });

  it("a 4th held body from one address is 429 before it is read, while another address passes", async () => {
    const holders = Array.from({ length: PER_IP }, () => hold());
    await until(() => slots() === PER_IP, "the address holds its slots");
    const over = open(fileHead, { "content-length": String(6 * 1024 * 1024) }, PATH);
    const r = await over.res;
    expect(r.status).toBe(429);
    expect(r.retryAfter).toBe("1");
    expect(slots()).toBe(PER_IP);
    over.req.destroy();
    expect((await add(undefined, OTHER)).status).toBe(201);
    for (const h of holders) h.req.destroy();
    await until(() => slots() === 0, "slots released");
  });

  it("the address gets its slot back after a success, a refusal and a cut connection", async () => {
    const holders = Array.from({ length: PER_IP - 1 }, () => hold());
    await until(() => slots() === PER_IP - 1, "all but one of the address's slots");
    const free = () => until(() => slots() === PER_IP - 1, "the last slot is free again");
    for (let i = 0; i < 2; i += 1) {
      expect((await add()).status).toBe(201);
      await free();
      expect((await add("refused")).status).toBe(422);
      await free();
      const cut = hold();
      await until(() => slots() === PER_IP, "the last slot taken");
      cut.req.destroy();
      await free();
    }
    for (const h of holders) h.req.destroy();
    await until(() => slots() === 0, "slots released");
  });
});

describe("GH-27 S1 (c): a read deadline", () => {
  it("a body that stops arriving is cut at the deadline: the socket is destroyed and the slot comes back", async () => {
    const slow = open(head("name") + "x");
    const closed = new Promise<number>((resolve) => {
      const t0 = Date.now();
      slow.req.on("close", () => resolve(Date.now() - t0));
      slow.req.on("error", () => undefined);
    });
    await until(() => control().inFlight() === 1, "slot taken by the slow sender");
    const after = await closed;
    expect(after).toBeGreaterThanOrEqual(DEADLINE_MS - 50);
    expect(after).toBeLessThan(DEADLINE_MS + 2_000);
    await until(() => control().inFlight() === 0, "slot released by the deadline");
    // the same request, finished in time, is served: the deadline is not a general failure
    expect((await whole(goodForm())).status).toBe(201);
  });
});

describe("GH-27 S1 (b): a per-IP gate before the body is read", () => {
  it("counts every multipart POST (valid or not), then answers 429 with Retry-After before reading", async () => {
    gateHits.clear();
    gateOn = true;
    const statuses: number[] = [];
    for (let i = 0; i < GATE_LIMIT; i += 1) statuses.push((await whole(goodForm())).status);
    expect(statuses).toEqual(Array(GATE_LIMIT).fill(201));
    rows.length = 0;
    // over the gate: a body that would be 400 if read is 429 while the client has sent a few bytes
    const over = open(head("name") + "x", { "content-length": String(6 * 1024 * 1024) });
    const r = await over.res;
    expect(r.status).toBe(429);
    expect(r.retryAfter).toBe("90");
    expect(control().inFlight()).toBe(0);
    over.req.destroy();
    expect(rows).toEqual([]);
    gateOn = false;
  });
});
