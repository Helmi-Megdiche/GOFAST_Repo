import { randomUUID } from "node:crypto";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { PdfCopies } from "../files/pdf-copies.ts";
import { PROVISIONAL } from "../provisional.ts";
import { FakeCaptcha } from "./captcha.ts";
import { ContactController } from "./contact.controller.ts";
import { ContactService } from "./contact.service.ts";
import { multipartForm } from "./multipart-form.ts";

// SEC10 (FE-06): over real connections, what happens to the copies when their senders leave, and when too many wait.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const files = new MemoryFileStore();
const copies = new PdfCopies(
  // The time limit is far away: on a busy machine it would come before what the test waits for.
  { ...PROVISIONAL.pdfCopy, waiting: 2, timeoutMs: 120_000 },
  fileURLToPath(new URL("../files/fixtures/pdf-child.mjs", import.meta.url)),
);
let app: NestFastifyApplication;
let port: number;

beforeAll(async () => {
  const service = new ContactService({
    port: { create: async () => ({ ref: "T-0001", receivedAt: new Date(0) }) },
    files,
    captcha: new FakeCaptcha(),
    ceiling: { check: async () => undefined },
    pdf: copies,
    limiter: { hit: async () => ({ allowed: true, retryAfterMs: 0 }), undo: async () => undefined },
    mac: (s, v) => `${s}:${v}`,
  });
  app = await createApp(
    { trustProxy: false },
    {
      controllers: [ContactController],
      providers: [{ provide: ContactService, useValue: service }],
    },
  );
  await app.listen(0, "127.0.0.1");
  port = (app.getHttpServer().address() as AddressInfo).port;
});
afterAll(() => app?.close());

/** Another loopback address as `from` is another sender for the API. */
function send(does: string, from = "127.0.0.1") {
  const { payload, headers } = multipartForm(
    {
      type: "question",
      name: "Salma Test",
      phone: "+21620111222",
      email: "salma@example.tn",
      message: "Bonjour, une question.",
      altcha: `ok-${randomUUID()}`,
    },
    [{ filename: "a.pdf", type: "application/pdf", bytes: Buffer.from(`%PDF- ${does}`) }],
  );
  const req = request({
    host: "127.0.0.1",
    port,
    path: "/v1/contact-requests",
    method: "POST",
    localAddress: from,
    headers: { ...headers, "content-length": payload.length, "idempotency-key": randomUUID() },
  });
  const answer = new Promise<{ status?: number; retryAfter?: string }>((resolve) => {
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode, retryAfter: res.headers["retry-after"] });
    });
    req.on("error", () => resolve({}));
  });
  req.end(payload);
  return { req, answer };
}
const load = (running: number, waiting: number) =>
  vi.waitFor(() => expect(copies.load).toEqual({ running, waiting }), 60_000);

it("SEC10 FE-06: past the line the answer is 429 with Retry-After; senders that leave free their places", async () => {
  const senders = [send("hang"), send("hang")];
  await load(2, 0);
  // Its two places: the third is refused, another address still gets in.
  expect(await send("wait 1").answer).toEqual({ status: 429, retryAfter: "5" });
  senders.push(send("hang", "127.0.0.2"), send("hang", "127.0.0.2"));
  await load(2, 2);
  expect(await send("wait 1", "127.0.0.3").answer).toEqual({ status: 429, retryAfter: "5" });
  for (const { req } of senders) req.destroy();
  await load(0, 0);
  const inFlight = () => app.getHttpAdapter().getInstance().multipartControl.inFlight();
  await vi.waitFor(() => expect(inFlight()).toBe(0), 60_000);
  expect(files.objects.size).toBe(0);
  expect(await send("wait 1").answer).toMatchObject({ status: 201 });
  expect(files.objects.size).toBe(1);
});
