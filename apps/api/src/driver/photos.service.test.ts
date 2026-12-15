import { MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import type { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { EICAR, FakeScanner } from "../files/scan.ts";
import { SAMPLES } from "../files/samples.ts";
import { ApiError } from "../http/errors.ts";
import type { Upload } from "../http/multipart.ts";
import type { Actor } from "../http/session.ts";
import { MissionPhotosService } from "./photos.service.ts";

// GH-230 (LIV-10, R502): the order of the answers of POST /v1/missions/{id}/photos, with a fake database that records what was asked.

const actor = {
  userId: "00000000-0000-4000-8000-000000000001",
  role: "driver",
} as unknown as Actor;
const MISSION = "00000000-0000-4000-8000-0000000000aa";
const PHOTO = "00000000-0000-4000-8000-0000000000bb";
const NOW = new Date("2026-12-01T10:00:00.000Z");

const upload = (bytes: Buffer, size = bytes.length): Upload => ({
  field: "file",
  bytes,
  size,
  sha256: "a".repeat(64),
});
const jpeg = () => upload(Buffer.concat([SAMPLES["image/jpeg"], Buffer.alloc(100, 1)]));

type Step =
  | { verdict: "open" | "ended" | "stored"; photo?: string }
  | { fail: { code: string; hint?: string } };
function setup(steps: Step[], now: () => Date = () => NOW) {
  const calls: string[] = [];
  const queue = [...steps];
  const db = {
    withActor: async (_a: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        execute: async (query: { queryChunks?: unknown[] }) => {
          calls.push(JSON.stringify(query.queryChunks));
          const step = queue.shift();
          if (!step) throw new Error("unexpected database call");
          if ("fail" in step)
            throw Object.assign(new Error("db"), step.fail, { hint: step.fail.hint });
          return { rows: [{ o_verdict: step.verdict, o_photo: step.photo ?? null }] };
        },
      }),
  } as unknown as Db;
  const files = new MemoryFileStore();
  const scanner = new FakeScanner();
  const service = new MissionPhotosService({ db, files, scanner, now });
  return { service, calls, files, scanner };
}
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("expected a refusal");
};

describe("GH-230 LIV-10 R502: the file is checked first, with no database call", () => {
  it("LIV-10: a type that is not jpeg or png (pdf, webp, text) is 400 invalidType before any database call, scan or store", async () => {
    for (const bytes of [SAMPLES["application/pdf"], SAMPLES["image/webp"], Buffer.from("hello")]) {
      const s = setup([]);
      const e = await refused(s.service.create(actor, MISSION, [upload(bytes)]));
      expect(e.code).toBe("VALIDATION_FAILED");
      expect(e.fields).toEqual([{ name: "file", reason: "invalidType" }]);
      expect(s.calls).toEqual([]);
      expect(s.scanner.scanned).toEqual([]);
      expect(s.files.objects.size).toBe(0);
    }
  });

  it("LIV-10: the type is read from the bytes, not from a name or a declared type (a pdf named .jpg is refused)", () => {
    expect(() =>
      MissionPhotosService.checkFile([
        upload(Buffer.concat([SAMPLES["application/pdf"], Buffer.alloc(10)])),
      ]),
    ).toThrow(ApiError);
  });

  it("LIV-10: 5 MB passes, one byte more is 400 tooLarge", () => {
    const head = SAMPLES["image/png"];
    const at = (n: number) => upload(Buffer.concat([head, Buffer.alloc(n - head.length)]), n);
    expect(MissionPhotosService.checkFile([at(MAX_ATTACHMENT_BYTES)]).type).toBe("image/png");
    expect(() => MissionPhotosService.checkFile([at(MAX_ATTACHMENT_BYTES + 1)])).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        fields: [{ name: "file", reason: "tooLarge" }],
      }),
    );
  });

  it("LIV-10: no file is 400 required, two files 400 tooMany", () => {
    expect(() => MissionPhotosService.checkFile([])).toThrowError(
      expect.objectContaining({ fields: [{ name: "file", reason: "required" }] }),
    );
    expect(() => MissionPhotosService.checkFile([jpeg(), jpeg()])).toThrowError(
      expect.objectContaining({ fields: [{ name: "file", reason: "tooMany" }] }),
    );
  });
});

describe("GH-230 LIV-10 R502: then the mission, then the scan, then the store, then the rows", () => {
  it("LIV-10: a clean jpeg is scanned, stored under photo/, and answers 201 with the photo id", async () => {
    const s = setup([{ verdict: "open" }, { verdict: "stored", photo: PHOTO }]);
    const a = await s.service.create(actor, MISSION, [jpeg()]);
    expect(a).toEqual({ status: 201, body: { photo_id: PHOTO } });
    expect(s.calls).toHaveLength(2);
    expect(s.scanner.scanned).toHaveLength(1);
    const [key, object] = [...s.files.objects.entries()][0]!;
    expect(key).toMatch(/^photo\/[0-9a-f-]{36}$/);
    expect(object.contentType).toBe("image/jpeg");
  });

  it("M1 R502: the file is marked scanned at the time of the clean verdict, not of the start of the request", async () => {
    const times = [new Date("2026-12-01T10:00:00.000Z"), new Date("2026-12-01T10:00:07.000Z")];
    const s = setup(
      [{ verdict: "open" }, { verdict: "stored", photo: PHOTO }],
      () => times.shift() ?? NOW,
    );
    await s.service.create(actor, MISSION, [jpeg()]);
    expect(s.calls[0]).toContain("2026-12-01T10:00:00.000Z");
    expect(s.calls[1]).toContain("2026-12-01T10:00:07.000Z");
  });

  it("LIV-10: a mission that has ended answers 200 stored false and nothing is scanned or stored", async () => {
    const s = setup([{ verdict: "ended" }]);
    const a = await s.service.create(actor, MISSION, [jpeg()]);
    expect(a).toEqual({ status: 200, body: { stored: false, reason: "missionEnded" } });
    expect(s.scanner.scanned).toEqual([]);
    expect(s.files.objects.size).toBe(0);
  });

  it("LIV-10: another driver's mission (P0002) is 404 and a mission never accepted is 409 status illegalMove, before the scan", async () => {
    const a = setup([{ fail: { code: "P0002" } }]);
    expect((await refused(a.service.create(actor, MISSION, [jpeg()]))).code).toBe("NOT_FOUND");
    const b = setup([{ fail: { code: "55000", hint: "illegalMove" } }]);
    const e = await refused(b.service.create(actor, MISSION, [jpeg()]));
    expect(e.code).toBe("STATE_CONFLICT");
    expect(e.fields).toEqual([{ name: "status", reason: "illegalMove" }]);
    expect(a.scanner.scanned.length + b.scanner.scanned.length).toBe(0);
  });

  it("R502: an infected file is 422 RULE_REFUSED file infected, nothing stored and no row written", async () => {
    const s = setup([{ verdict: "open" }]);
    const bad = upload(Buffer.concat([SAMPLES["image/jpeg"], Buffer.from(EICAR)]));
    const e = await refused(s.service.create(actor, MISSION, [bad]));
    expect(e.code).toBe("RULE_REFUSED");
    expect(e.fields).toEqual([{ name: "file", reason: "infected" }]);
    expect(s.files.objects.size).toBe(0);
    expect(s.calls).toHaveLength(1); // the dry run only
  });

  it("R502: a scan that is down is 503 PROVIDER_UNAVAILABLE, nothing stored (a file with no verdict is never stored)", async () => {
    const s = setup([{ verdict: "open" }]);
    s.scanner.down = true;
    expect((await refused(s.service.create(actor, MISSION, [jpeg()]))).code).toBe(
      "PROVIDER_UNAVAILABLE",
    );
    expect(s.files.objects.size).toBe(0);
    expect(s.calls).toHaveLength(1);
  });

  it("LIV-10: a store that is down is 503 and no row is written", async () => {
    const s = setup([{ verdict: "open" }]);
    s.files.down = true;
    expect((await refused(s.service.create(actor, MISSION, [jpeg()]))).code).toBe(
      "PROVIDER_UNAVAILABLE",
    );
    expect(s.calls).toHaveLength(1);
  });

  it("LIV-10: a mission that ends between the dry run and the write deletes the object and answers 200 stored false", async () => {
    const s = setup([{ verdict: "open" }, { verdict: "ended" }]);
    const a = await s.service.create(actor, MISSION, [jpeg()]);
    expect(a.status).toBe(200);
    expect(s.files.objects.size).toBe(0);
  });

  it("LIV-10: a database failure on the write deletes the object", async () => {
    const s = setup([{ verdict: "open" }, { fail: { code: "XX000" } }]);
    await refused(s.service.create(actor, MISSION, [jpeg()]));
    expect(s.files.objects.size).toBe(0);
  });
});
