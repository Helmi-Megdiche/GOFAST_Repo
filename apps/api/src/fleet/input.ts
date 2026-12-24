import { ApiError } from "../http/errors.ts";
import { UUID } from "../http/cursor.ts";
import { isDay } from "../vehicles/vehicles.service.ts";

// GES-07: what the fleet's services check before the database (RV-22).

export const invalid = (name: string, reason = "invalid") =>
  new ApiError("VALIDATION_FAILED", [{ name, reason }]);

/** A free text as it is stored: trimmed, not empty, no control character or NUL. Only a note has line breaks, stored as `\n`. */
export function textOf(name: string, raw: string): string {
  const text = (name === "note" ? raw.replace(/\r\n?/g, "\n") : raw).trim();
  const line = name === "note" ? text.replaceAll("\n", "") : text;
  if (!text || /[\p{Cc}\p{Cs}]/u.test(line)) throw invalid(name);
  return text;
}

/** The first day the fleet records: an earlier one is a typing mistake. */
const FIRST_DAY = "2000-01-01";

/** The fields sent, with their texts cleaned and their days checked. */
export function cleaned<T extends object>(body: T, texts: string[], days: string[] = []): T {
  const out = { ...body } as Record<string, unknown>;
  for (const k of texts) if (typeof out[k] === "string") out[k] = textOf(k, out[k] as string);
  for (const k of days) {
    const value = out[k];
    if (typeof value === "string" && (!isDay(value) || value < FIRST_DAY)) throw invalid(k);
  }
  return out as T;
}

/** The text searched: null when nothing but spaces. */
export function searchOf(q: string | undefined): string | null {
  if (q?.includes("\u0000")) throw invalid("q");
  return q?.trim() || null;
}

export const day = (name: string, value: string | undefined): string | null => {
  if (value === undefined) return null;
  if (!isDay(value)) throw invalid(name);
  return value;
};

export const isUuid = (v: unknown): boolean => typeof v === "string" && UUID.test(v);
export const isInt = (v: unknown): boolean =>
  typeof v === "number" && Number.isInteger(v) && Math.abs(v) <= 2_147_483_647;

export const encodeCursor = (parts: unknown[]): string =>
  Buffer.from(JSON.stringify(parts), "utf8").toString("base64url");

/** The parts of a cursor of ours, each checked; any other is 400 on `cursor`. */
export function decodeCursor(cursor: string, checks: ((v: unknown) => boolean)[]): unknown[] {
  try {
    const parts = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (
      Array.isArray(parts) &&
      parts.length === checks.length &&
      checks.every((check, i) => check(parts[i]))
    )
      return parts;
  } catch {
    // not our cursor: refused below
  }
  throw invalid("cursor");
}

/** `limit + 1` rows were asked for: the page and the cursor of its last row. */
export function pageOf<T>(
  rows: T[],
  limit: number,
  keyOf: (row: T) => unknown[],
): { page: T[]; next_cursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    page,
    next_cursor: rows.length > limit && last ? encodeCursor(keyOf(last)) : null,
  };
}
