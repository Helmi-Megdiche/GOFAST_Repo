import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./api";
import {
  FILE_TIMEOUT_MS,
  createFileClient,
  fileSize,
  canRetryUpload,
  keepsUploadKey,
  openAttachment,
  uploadAttachment,
  uploadRefusalOf,
} from "./claim-files";

const BASE = "http://bo.test";
const answering = (status: number, body: unknown, type = "application/json") => {
  const seen: Request[] = [];
  const client = createApiClient({
    baseUrl: BASE,
    fetch: async (request) => {
      seen.push(request);
      return new Response(type === "application/json" ? JSON.stringify(body) : (body as string), {
        status,
        headers: { "content-type": type },
      });
    },
  });
  return { client, seen };
};
const cut = createApiClient({
  baseUrl: BASE,
  fetch: async () => {
    throw new TypeError("cut");
  },
});
const refusal = (reason: string, code = "X") => ({
  error: { code, message: "no", fields: [{ name: "file", reason }], trace_id: "t" },
});
const file = () => new File(["%PDF-1.4"], "a.pdf", { type: "application/pdf" });

describe("BO-12 claim files: upload and opening", () => {
  it("BO-12: uploads one multipart part with the key", async () => {
    const stored = { id: "f1", name: "a.pdf", content_type: "application/pdf", size_bytes: 8 };
    const { client, seen } = answering(201, stored);
    expect(await uploadAttachment(client, file(), "key-1")).toEqual({ status: "ok", item: stored });
    expect(new URL(seen[0]!.url).pathname).toBe("/v1/ticket-attachments");
    expect(seen[0]!.headers.get("idempotency-key")).toBe("key-1");
    const form = await seen[0]!.formData();
    expect([...form.keys()]).toEqual(["file"]);
  });

  it("BO-12: names each refusal of an upload", () => {
    const of = (status: number, reason: string, code?: string) =>
      uploadRefusalOf(status, refusal(reason, code));
    expect(of(400, "tooLarge")).toBe("tooLarge");
    expect(of(400, "badType")).toBe("badType");
    expect(of(400, "pdfRefused")).toBe("pdfRefused");
    expect(of(400, "required")).toBe("invalid");
    expect(of(400, "tooMany")).toBe("invalid");
    expect(of(422, "infected")).toBe("infected");
    expect(of(422, "tooManyUnsent")).toBe("tooManyUnsent");
    expect(of(429, "")).toBe("rateLimited");
    expect(of(409, "busy")).toBe("busy");
    expect(of(409, "", "KEY_REUSED")).toBe("keyReused");
    expect(of(403, "")).toBe("forbidden");
    expect(of(500, "")).toBeNull();
  });

  it.each([
    ["scanUnavailable", "scanDown"],
    ["storeUnavailable", "storeDown"],
    ["storageFull", "storageFull"],
    ["", "serviceDown"],
  ] as const)(
    "T59 BO-12: a 503 with reason '%s' is %s, retried with the same key",
    (reason, said) => {
      const answer = reason ? refusal(reason) : {};
      expect(uploadRefusalOf(503, answer)).toBe(said);
      expect([canRetryUpload(said), keepsUploadKey(said)]).toEqual([true, true]);
    },
  );

  it("R202 BO-12: the key stays while nothing is decided, and changes after a definite refusal", () => {
    for (const kept of ["unavailable", "busy", "rateLimited", "scanDown"] as const)
      expect(keepsUploadKey(kept)).toBe(true);
    for (const renewed of ["expired", "keyReused", "infected", "invalid"] as const)
      expect(keepsUploadKey(renewed)).toBe(false);
  });

  it("BO-12: a cut is unavailable, a 401 asks for the session", async () => {
    expect(await uploadAttachment(cut, file(), "k")).toEqual({ status: "unavailable" });
    expect(await openAttachment(cut, "T-1", "f1")).toEqual({ status: "unavailable" });
    const { client } = answering(401, refusal(""));
    expect(await openAttachment(client, "T-1", "f1")).toEqual({ status: "unauthorized" });
  });

  it("DR21: opening gives the bytes, or why not", async () => {
    const ok = answering(200, "bytes", "application/pdf");
    const answer = await openAttachment(ok.client, "T-1", "f1");
    expect(answer.status === "ok" && (await answer.blob.text())).toBe("bytes");
    expect(new URL(ok.seen[0]!.url).pathname).toBe("/v1/tickets/T-1/attachments/f1");
    for (const [status, reason, expected] of [
      [422, "infected", "infected"],
      [404, "", "gone"],
      [403, "", "gone"],
    ] as const)
      expect(await openAttachment(answering(status, refusal(reason)).client, "T-1", "f1")).toEqual({
        status: "refused",
        refusal: expected,
      });
    expect(await openAttachment(answering(503, refusal("")).client, "T-1", "f1")).toEqual({
      status: "unavailable",
    });
  });

  it("BO-12: the file client waits 60 s, the scan runs inside the request", async () => {
    vi.useFakeTimers();
    try {
      expect(FILE_TIMEOUT_MS).toBe(60_000);
      let signal: AbortSignal | undefined;
      const client = createFileClient({
        baseUrl: BASE,
        fetch: (request) => {
          signal = request.signal;
          return new Promise((_, reject) =>
            request.signal.addEventListener("abort", () => reject(new Error("aborted"))),
          );
        },
      });
      const answer = uploadAttachment(client, file(), "k");
      await vi.advanceTimersByTimeAsync(59_000);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await answer).toEqual({ status: "unavailable" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("BO-12: sizes read in Ko or Mo (1 Mo = 1024 x 1024)", () => {
    expect(fileSize(1)).toEqual({ unit: "kb", value: 1 });
    expect(fileSize(1536)).toEqual({ unit: "kb", value: 2 });
    expect(fileSize(1024 * 1024 - 1)).toEqual({ unit: "mb", value: 1 });
    expect(fileSize(1.25 * 1024 * 1024)).toEqual({ unit: "mb", value: 1.3 });
    expect(fileSize(5 * 1024 * 1024)).toEqual({ unit: "mb", value: 5 });
  });
});
