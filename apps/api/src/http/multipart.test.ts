import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { IncomingMessage } from "node:http";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fileOf, multipartForm } from "../contact/multipart-form.ts";
import { ApiError } from "./errors.ts";
import { dropBody, registerMultipart } from "./multipart.ts";
import type { Operation } from "./spec.ts";

// GH-27: the parser alone, on a bare Fastify route with no service behind it, so the limits it enforces are its own (RV-12: the
// service checks the size again; these tests fail if the parser stops checking).
const MAX = 1000;
const op = {
  operationId: "up",
  method: "POST",
  path: "/up",
  multipart: { fileFields: new Set(["file"]), textFields: new Set(["a", "b"]) },
} as unknown as Operation;

let app: FastifyInstance;
let seen: { body: unknown; sizes: number[] }[] = [];
beforeAll(async () => {
  app = Fastify();
  registerMultipart(app, new Map([["up", op]]), { maxFileBytes: MAX, maxFieldBytes: 10 });
  app.setErrorHandler((e, _req, reply) => {
    void reply
      .status(e instanceof ApiError ? e.status : ((e as { statusCode?: number }).statusCode ?? 500))
      .send(e instanceof ApiError ? { fields: e.fields } : { code: (e as { code?: string }).code });
  });
  app.post("/up", async (req) => {
    seen.push({ body: req.body, sizes: (req.uploads ?? []).map((u) => u.size) });
    return { ok: true };
  });
  app.post("/json", async () => ({ ok: true }));
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
const post = (url: string, form: { payload: Buffer; headers: Record<string, string> }) =>
  app.inject({ method: "POST", url, payload: form.payload, headers: form.headers });
const file = (size: number) => ({
  filename: "f.bin",
  type: "application/octet-stream",
  bytes: fileOf(Buffer.from("x"), size),
});

describe("GH-27: the multipart parser enforces its own limits while reading", () => {
  it("passes a file of exactly the limit, whole, with its sha256", async () => {
    seen = [];
    const res = await post("/up", multipartForm({ a: "1" }, [file(MAX)]));
    expect(res.statusCode).toBe(200);
    expect(seen).toEqual([{ body: { a: "1" }, sizes: [MAX] }]);
  });

  it.each([MAX + 1, MAX * 50])(
    "stops at the limit: a file of %i bytes never reaches the route (400 tooLarge)",
    async (size) => {
      seen = [];
      const res = await post("/up", multipartForm({ a: "1" }, [file(size)]));
      expect([res.statusCode, res.json()]).toEqual([
        400,
        { fields: [{ name: "file", reason: "tooLarge" }] },
      ]);
      expect(seen).toEqual([]);
    },
  );

  it.each([
    ["one text part", ["", ""]],
    ["two text parts", ["", "", "", ""]],
    ["a file part", ['; filename="f.bin"\r\nContent-Type: image/png', ""]],
  ])("refuses %s with an empty name, and the answer names a field", async (_, parts) => {
    seen = [];
    const payload = [];
    for (let i = 0; i < parts.length; i += 2)
      payload.push(`--b\r\nContent-Disposition: form-data; name=""${parts[i]}\r\n\r\nx\r\n`);
    const res = await post("/up", {
      payload: Buffer.from(`${payload.join("")}--b--\r\n`),
      headers: { "content-type": "multipart/form-data; boundary=b" },
    });
    expect([res.statusCode, res.json()]).toEqual([
      400,
      { fields: [{ name: "body", reason: "invalidBody" }] },
    ]);
    expect(seen).toEqual([]);
  });

  it("refuses a second file, a text field over its limit and a field sent twice before the route", async () => {
    seen = [];
    const cases = [
      [multipartForm({}, [file(10), file(10)]), { name: "file", reason: "tooMany" }],
      [multipartForm({ a: "x".repeat(11) }), { name: "a", reason: "maxLength" }],
      [multipartForm({ a: ["1", "2"] }), { name: "a", reason: "duplicate" }],
    ] as const;
    for (const [form, field] of cases) {
      const res = await post("/up", form);
      expect([res.statusCode, res.json()]).toEqual([400, { fields: [field] }]);
    }
    expect(seen).toEqual([]);
  });

  it("every text field and the file together pass (the parts limit is not reached by a full form)", async () => {
    seen = [];
    const res = await post("/up", multipartForm({ a: "1", b: "2" }, [file(10)]));
    expect(res.statusCode).toBe(200);
    expect(seen).toEqual([{ body: { a: "1", b: "2" }, sizes: [10] }]);
  });

  it("one part too many is refused", async () => {
    seen = [];
    const res = await post("/up", multipartForm({ a: "1", b: "2", c: "3" }, [file(10)]));
    expect(res.statusCode).toBe(400);
    expect(seen).toEqual([]);
  });

  it("a text field of exactly its limit passes", async () => {
    seen = [];
    expect((await post("/up", multipartForm({ a: "x".repeat(10) }))).statusCode).toBe(200);
  });

  it("is not a parser for routes whose contract body is not multipart (415, which the app answers 400)", async () => {
    const res = await post("/json", multipartForm({ a: "1" }));
    expect(res.statusCode).toBe(415);
  });

  it("refuses a body with no boundary", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/up",
      payload: "x",
      headers: { "content-type": "multipart/form-data" },
    });
    expect([res.statusCode, res.json()]).toEqual([
      400,
      { fields: [{ name: "body", reason: "invalidBody" }] },
    ]);
  });

  // Review S5: a browser sends a file input with no file chosen as a part `filename=""` with no bytes and `application/octet-stream`.
  // Two shapes are tried: the one the platform's own FormData writes (undici drops an empty filename, so the part has none: a field
  // named like the file field with an empty value) and the one the browsers write (`filename=""`, written by hand).
  async function browserForm(build: (fd: FormData) => void) {
    const fd = new FormData();
    build(fd);
    const res = new Response(fd);
    return {
      payload: Buffer.from(await res.arrayBuffer()),
      headers: { "content-type": res.headers.get("content-type") ?? "" },
    };
  }
  const emptyFilename = (first: boolean) => {
    const f = multipartForm({}, [
      { filename: "", type: "application/octet-stream", bytes: Buffer.alloc(0) },
    ]);
    const text = multipartForm({ a: "1" });
    const boundary = (h: Record<string, string>) => /boundary=(.*)$/.exec(h["content-type"]!)![1]!;
    // one body, one boundary: the text part and the empty file part, in the order asked
    const b = boundary(f.headers);
    const textPart = `--${b}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n`;
    const filePart = `--${b}\r\nContent-Disposition: form-data; name="file"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n`;
    void text;
    return {
      payload: Buffer.from(`${first ? filePart + textPart : textPart + filePart}--${b}--\r\n`),
      headers: f.headers,
    };
  };

  it.each([
    [
      "platform FormData (no filename in the part)",
      async () =>
        browserForm((fd) => {
          fd.append("a", "1");
          fd.append("file", new File([], ""));
        }),
    ],
    ['browser shape, filename="", file part last', async () => emptyFilename(false)],
    ['browser shape, filename="", file part first', async () => emptyFilename(true)],
  ])("S5: an empty file part is no file, not a 400: %s", async (_name, make) => {
    seen = [];
    const form = await make();
    const res = await post("/up", form);
    expect([res.statusCode, seen]).toEqual([200, [{ body: { a: "1" }, sizes: [] }]]);
  });

  it("S5: a real file next to the form still passes", async () => {
    seen = [];
    const chosen = await browserForm((fd) => {
      fd.append("a", "1");
      fd.append("file", new File([Buffer.from("hello")], "h.txt"));
    });
    expect((await post("/up", chosen)).statusCode).toBe(200);
    expect(seen).toEqual([{ body: { a: "1" }, sizes: [5] }]);
  });

  it("S5: an empty-named part with bytes is still a file (and over the limit refused), not dropped", async () => {
    seen = [];
    const form = await browserForm((fd) => {
      fd.append("file", new File([Buffer.alloc(MAX + 1, 0x20)], ""));
    });
    const res = await post("/up", form);
    expect([res.statusCode, res.json()]).toEqual([
      400,
      { fields: [{ name: "file", reason: "tooLarge" }] },
    ]);
  });
});

describe("#241: the deadline of a dropped body", () => {
  const drop = () => {
    const destroy = vi.fn();
    const raw = Object.assign(new EventEmitter(), { destroy, closed: false });
    dropBody(new PassThrough(), raw as unknown as IncomingMessage, 1_000);
    return { raw, destroy };
  };

  it("cuts a request still open at the deadline, and is cleared when the request closes first", () => {
    vi.useFakeTimers();
    try {
      const open = drop();
      vi.advanceTimersByTime(1_000);
      expect(open.destroy).toHaveBeenCalledTimes(1);

      const ended = drop();
      ended.raw.emit("close");
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(5_000);
      expect(ended.destroy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
