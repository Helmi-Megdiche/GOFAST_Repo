import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import { addOrderNote, fetchOrderNotes, noteRefusalOf, noteProblem } from "./order-notes";

const ID = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";
const body = (name: string, reason: string, code = "STATE_CONFLICT") => ({
  error: { code, message: "x", fields: [{ name, reason }], trace_id: "t" },
});
const client = (status: number, answer: unknown, seen: Request[] = []) =>
  createApiClient({
    baseUrl: "http://test",
    fetch: async (request) => {
      seen.push(request);
      return new Response(JSON.stringify(answer), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });

describe("ZB7 A03 order notes", () => {
  it("counts code points after the trim, and refuses blank and NUL", () => {
    expect(noteProblem("   \n ")).toBe("blank");
    expect(noteProblem(` ${"😀".repeat(1000)} `)).toBeNull();
    expect(noteProblem("a".repeat(1001))).toBe("tooLong");
    expect(noteProblem("a\u0000b")).toBe("invalid");
    expect(noteProblem("Appeler avant.")).toBeNull();
  });

  it.each([
    [400, body("text", "required", "VALIDATION_FAILED"), "blank"],
    [400, body("text", "tooLong", "VALIDATION_FAILED"), "tooLong"],
    [400, body("text", "invalid", "VALIDATION_FAILED"), "invalid"],
    [403, {}, "forbidden"],
    [404, {}, "notFound"],
    [409, body("note", "tooManyNotes"), "tooManyNotes"],
    [409, body("note", "accountClosed"), "accountClosed"],
    [409, body("request", "busy"), "busy"],
    [409, body("Idempotency-Key", "reused", "KEY_REUSED"), "keyReused"],
    [409, {}, null],
    [500, {}, null],
    [503, {}, null],
  ] as const)("names the refusal of a %i", (status, answer, refusal) => {
    expect(noteRefusalOf(status, answer)).toBe(refusal);
  });

  it("sends the text with its Idempotency-Key", async () => {
    const seen: Request[] = [];
    const answer = await addOrderNote(
      client(201, { id: ID, created_at: "2026-12-10T08:00:00Z" }, seen),
      ID,
      "Appeler avant.",
      "key-1",
    );
    expect(answer.status).toBe("ok");
    expect(seen[0]!.method).toBe("POST");
    expect(new URL(seen[0]!.url).pathname).toBe(`/v1/orders/${ID}/notes`);
    expect(seen[0]!.headers.get("Idempotency-Key")).toBe("key-1");
    expect(await seen[0]!.json()).toEqual({ text: "Appeler avant." });
  });

  it("takes a lost answer as unavailable, never as busy", async () => {
    const answer = await addOrderNote(
      client(409, body("request", "answerLost")),
      ID,
      "Appeler avant.",
      "key-1",
    );
    expect(answer.status).toBe("unavailable");
  });

  it.each([
    [200, "ok"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "notFound"],
    [500, "unavailable"],
  ] as const)("reads the notes: %i is %s", async (status, expected) => {
    const answer = await fetchOrderNotes(client(status, { items: [] }), ID);
    expect(answer.status).toBe(expected);
  });
});
