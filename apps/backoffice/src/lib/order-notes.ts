import { claimMessageProblem } from "@fastgo/domain";
import type { components } from "@fastgo/contract";
import { failureOf, sendStep, type Failure, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";

// ZB7 BO-08 (mockup A03 "Note interne"): the staff's notes on an order. A note is added and never changed or removed.

export type OrderNote = components["schemas"]["OrderNote"];
type NoteAdded = components["schemas"]["OrderNoteAdded"];

/** The contract's `maxLength`, counted on the trimmed text in code points. */
export const NOTE_MAX_CHARS = 1000;
/** Provisional, as the contract says: the API refuses the next one (409 `tooManyNotes`). */
export const NOTES_PER_ORDER = 100;

/** Why a note is not added: a key of `backoffice.orders.detail.notes.errors`. */
export type NoteRefusal =
  | "blank"
  | "tooLong"
  | "invalid"
  | "tooManyNotes"
  | "accountClosed"
  | "busy"
  | "keyReused"
  | "forbidden"
  | "notFound";

/** What the form itself refuses, before any request. */
export function noteProblem(text: string): "blank" | "tooLong" | "invalid" | null {
  const found = claimMessageProblem(text, NOTE_MAX_CHARS);
  return found === "minLength" ? "blank" : found === "maxLength" ? "tooLong" : found;
}

/** `null` is not a refusal (a 5xx, or a 409 nothing here names): the screen then says the note may be saved. */
export function noteRefusalOf(status: number, body: unknown): NoteRefusal | null {
  const error = (body as { error?: { code?: string; fields?: { reason?: string }[] } } | undefined)
    ?.error;
  const reasons = (error?.fields ?? []).map((f) => f.reason);
  if (status === 403) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 409) {
    if (error?.code === "KEY_REUSED") return "keyReused";
    return (
      (["tooManyNotes", "accountClosed", "busy"] as const).find((r) => reasons.includes(r)) ?? null
    );
  }
  if (status === 400)
    return reasons.includes("required")
      ? "blank"
      : reasons.includes("tooLong")
        ? "tooLong"
        : "invalid";
  return null;
}

export type NotesAnswer = { status: "ok"; items: OrderNote[] } | { status: "notFound" } | Failure;

/** GET /v1/orders/{id}/notes: every note, the newest first. */
export async function fetchOrderNotes(client: ApiClient, id: string): Promise<NotesAnswer> {
  try {
    const { data, response } = await client.GET("/v1/orders/{id}/notes", {
      params: { path: { id } },
    });
    if (response.ok && data) return { status: "ok", items: data.items };
    if (response.status === 404) return { status: "notFound" };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** POST /v1/orders/{id}/notes. */
export const addOrderNote = (
  client: ApiClient,
  id: string,
  text: string,
  key: string,
): Promise<StepAnswerOf<NoteAdded, NoteRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/orders/{id}/notes", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
        body: { text },
      }),
    noteRefusalOf,
  );
