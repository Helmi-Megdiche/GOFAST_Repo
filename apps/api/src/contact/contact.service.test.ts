import { CONTACT_NAME_MAX_CHARS, MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../http/errors.ts";
import type { Upload } from "../http/multipart.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { SAMPLES } from "../files/samples.ts";
import { FakeCaptcha } from "./captcha.ts";
import {
  type ContactPort,
  type ContactRequestInput,
  type ContactRow,
  ContactService,
  nameProblem,
} from "./contact.service.ts";

const AT = new Date("2026-12-13T10:00:00Z");
const upload = (bytes: Buffer): Upload => ({
  field: "file",
  bytes,
  size: bytes.length,
  sha256: "a".repeat(64),
});
const input = (over: Partial<ContactRequestInput> = {}): ContactRequestInput => ({
  type: "question",
  name: "  Salma Test  ",
  phone: "+21620111222",
  email: "salma@example.tn",
  message: "  Bonjour, une question.  ",
  altcha: "ok-1",
  ...over,
});

function setup(opts: { limitAllowed?: boolean; portFails?: boolean } = {}) {
  const files = new MemoryFileStore();
  const captcha = new FakeCaptcha();
  const calls = { limiter: 0, port: [] as ContactRow[] };
  const port: ContactPort = {
    async create(row) {
      calls.port.push(row);
      if (opts.portFails) throw new Error("insert failed");
      return { ref: "T-0042", receivedAt: AT };
    },
  };
  const service = new ContactService({
    port,
    files,
    captcha,
    ceiling: { check: async () => undefined },
    limiter: {
      async hit() {
        calls.limiter += 1;
        return { allowed: opts.limitAllowed ?? true, retryAfterMs: 61_000 };
      },
    },
    mac: (s, v) => `${s}:${v}`,
    now: () => AT,
  });
  return { service, files, captcha, calls };
}
const ctx = { ip: "10.27.0.1" };
async function refusal(p: Promise<unknown>): Promise<ApiError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof ApiError)) throw new Error(`expected an ApiError, got ${String(e)}`);
  return e;
}

describe("GH-27 FE-06: the contact service", () => {
  it("opens the ticket: trimmed text, normalized tracking code, the file stored under a random key with the type read from its bytes", async () => {
    const { service, files, calls } = setup();
    const out = await service.create(
      input({ tracking_code: " fg-7k4m-2qxp " }),
      [upload(SAMPLES["image/png"])],
      ctx,
    );
    expect(out).toEqual({ reference: "T-0042", received_at: AT.toISOString() });
    const [row] = calls.port;
    expect(row).toMatchObject({
      name: "Salma Test",
      body: "Bonjour, une question.",
      trackingCode: "FG-7K4M-2QXP",
      type: "question",
    });
    expect(row?.file).toMatchObject({
      mimeType: "image/png",
      size: SAMPLES["image/png"].length,
      sha256: "a".repeat(64),
    });
    expect(row?.file?.key).toMatch(/^contact\/[0-9a-f-]{36}$/);
    expect([...files.objects.keys()]).toEqual([row?.file?.key]);
    expect(files.objects.get(row!.file!.key)?.contentType).toBe("image/png");
  });

  it("an empty tracking code is no code, and no file is no file row", async () => {
    const { service, calls, files } = setup();
    await service.create(input({ tracking_code: "   " }), [], ctx);
    expect(calls.port[0]).toMatchObject({ trackingCode: null, file: null });
    expect(files.objects.size).toBe(0);
  });

  // 1. 400: before the limiter, the captcha, the store and the database.
  it.each([
    ["a blank name", input({ name: "   " }), [], "name", "minLength"],
    ["a NUL in the name", input({ name: "Sal\u0000ma" }), [], "name", "invalid"],
    [
      "a name over the cap",
      input({ name: "é".repeat(CONTACT_NAME_MAX_CHARS + 1) }),
      [],
      "name",
      "maxLength",
    ],
    ["a blank message", input({ message: " \n " }), [], "message", "minLength"],
    ["a NUL in the message", input({ message: "a\u0000b" }), [], "message", "invalid"],
    [
      "a text file (a .jpg name changes nothing: no name reaches the service)",
      input(),
      [upload(Buffer.from("just text"))],
      "file",
      "badType",
    ],
    [
      "a file over 5 MB (the parser's limit, checked again)",
      input(),
      [{ ...upload(SAMPLES["image/jpeg"]), size: MAX_ATTACHMENT_BYTES + 1 }],
      "file",
      "tooLarge",
    ],
    [
      "two files",
      input(),
      [upload(SAMPLES["image/jpeg"]), upload(SAMPLES["image/png"])],
      "file",
      "tooMany",
    ],
  ] as const)(
    "400 for %s, with nothing counted, spent or stored",
    async (_n, body, ups, name, reason) => {
      const { service, files, captcha, calls } = setup();
      const e = await refusal(service.create(body, [...ups], ctx));
      expect([e.status, e.code]).toEqual([400, "VALIDATION_FAILED"]);
      expect(e.fields).toContainEqual({ name, reason });
      expect(calls).toEqual({ limiter: 0, port: [] });
      expect(captcha.spent.size).toBe(0);
      expect(files.objects.size).toBe(0);
    },
  );

  it("the name rule: exactly the cap passes, trimmed first", () => {
    expect(nameProblem(` ${"é".repeat(CONTACT_NAME_MAX_CHARS)} `)).toBeNull();
    expect(nameProblem("😀".repeat(CONTACT_NAME_MAX_CHARS))).toBeNull();
    expect(nameProblem("😀".repeat(CONTACT_NAME_MAX_CHARS + 1))).toBe("maxLength");
  });

  it("2. 429 per IP before the captcha: the answer is not spent", async () => {
    const { service, captcha, calls, files } = setup({ limitAllowed: false });
    const e = await refusal(service.create(input(), [upload(SAMPLES["image/jpeg"])], ctx));
    expect([e.status, e.code, e.retryAfterSeconds]).toEqual([429, "TOO_MANY_ATTEMPTS", 61]);
    expect(captcha.spent.size).toBe(0);
    expect(calls.port).toEqual([]);
    expect(files.objects.size).toBe(0);
  });

  it("3. 422 captcha failed, before the tracking code and before anything is stored", async () => {
    const { service, calls, files } = setup();
    const e = await refusal(
      service.create(
        input({ altcha: "bad", tracking_code: "nope" }),
        [upload(SAMPLES["image/jpeg"])],
        ctx,
      ),
    );
    expect([e.status, e.code, e.fields]).toEqual([
      422,
      "RULE_REFUSED",
      [{ name: "captcha", reason: "failed" }],
    ]);
    expect(calls.port).toEqual([]);
    expect(files.objects.size).toBe(0);
  });

  it("3. a used answer is refused (single use)", async () => {
    const { service } = setup();
    await service.create(input(), [], ctx);
    const e = await refusal(service.create(input(), [], ctx));
    expect(e.fields).toEqual([{ name: "captcha", reason: "failed" }]);
  });

  it("4. 422 tracking code: nothing stored, and the captcha answer is given back (RV-22)", async () => {
    const { service, calls, files, captcha } = setup();
    const e = await refusal(
      service.create(input({ tracking_code: "FG-12" }), [upload(SAMPLES["image/jpeg"])], ctx),
    );
    expect([e.status, e.code, e.fields]).toEqual([
      422,
      "RULE_REFUSED",
      [{ name: "tracking_code", reason: "trackingInvalid" }],
    ]);
    expect(calls.port).toEqual([]);
    expect(files.objects.size).toBe(0);
    expect(captcha.spent.size).toBe(0);
    // The same answer works with the code fixed.
    await expect(
      service.create(input({ tracking_code: "FG-7K4M-2QXP" }), [], ctx),
    ).resolves.toMatchObject({ reference: "T-0042" });
  });

  it("5. a store that is down: 503, no database call, the answer given back", async () => {
    const { service, calls, files, captcha } = setup();
    files.down = true;
    const e = await refusal(service.create(input(), [upload(SAMPLES["application/pdf"])], ctx));
    expect([e.status, e.code]).toEqual([503, "PROVIDER_UNAVAILABLE"]);
    expect(calls.port).toEqual([]);
    expect(captcha.spent.size).toBe(0);
  });

  it("5. a failed insert deletes the object it stored (no orphan) and gives the answer back", async () => {
    const { service, calls, files, captcha } = setup({ portFails: true });
    await expect(service.create(input(), [upload(SAMPLES["image/webp"])], ctx)).rejects.toThrow(
      "insert failed",
    );
    expect(calls.port).toHaveLength(1);
    expect(files.objects.size).toBe(0);
    expect(captcha.spent.size).toBe(0);
  });

  it("M5: a failed insert logs the key of the object it removes, at error level", async () => {
    const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    try {
      const { service, calls } = setup({ portFails: true });
      await expect(service.create(input(), [upload(SAMPLES["image/webp"])], ctx)).rejects.toThrow();
      const logged = error.mock.calls.map((c) => String(c[0]));
      expect(logged.some((l) => /contact\/[0-9a-f-]{36}/.test(l))).toBe(true);
      expect(calls.port).toHaveLength(1);
    } finally {
      error.mockRestore();
    }
  });

  it("5. a failed insert whose clean-up also fails still answers the insert's error", async () => {
    const { service, files } = setup({ portFails: true });
    files.failDelete = true;
    await expect(service.create(input(), [upload(SAMPLES["image/webp"])], ctx)).rejects.toThrow(
      "insert failed",
    );
    expect(files.objects.size).toBe(1);
  });

  it("the challenge is limited per IP", async () => {
    const { service } = setup({ limitAllowed: false });
    const e = await refusal(service.challenge(ctx));
    expect([e.status, e.code]).toEqual([429, "TOO_MANY_ATTEMPTS"]);
  });
});
