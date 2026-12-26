import { readJson, removeKey, writeJson } from "../storage";

/**
 * CMD-03, R202: the orders this tab placed as a guest and may not be able to read (a replay sets no
 * cookie, the session could not be read, or another account signed in since). W16 shows their number
 * instead of asking for a sign-in. Numbers only.
 */
const KEY = "fg.order.placedHere";

function list(): string[] {
  try {
    const seen: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "[]");
    return Array.isArray(seen) ? seen.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function rememberPlaced(code: string): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify([...list(), code].slice(-20)));
  } catch {
    // Blocked storage: W16 asks for a sign-in.
  }
}

export function placedHere(code: string): boolean {
  return list().includes(code);
}

/** The last orders this browser placed, by idempotency key: another tab showing the same draft finds its order (R202). */
const KEYS = "fg.order.placedKeys";
type Placed = { key: string; code: string };

function placedKeys(): Placed[] {
  const saved = readJson(KEYS);
  if (!Array.isArray(saved)) return [];
  return saved.filter(
    (item): item is Placed => typeof item?.key === "string" && typeof item?.code === "string",
  );
}

export function rememberKey(key: string, code: string): void {
  writeJson(KEYS, [...placedKeys().filter((item) => item.key !== key), { key, code }].slice(-5));
}

export function codeOfKey(key: string): string | null {
  return placedKeys().find((item) => item.key === key)?.code ?? null;
}

/** R105: these are the person's order numbers, so closing the account removes both. */
export function forgetPlaced(): void {
  removeKey(KEYS);
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Blocked storage: nothing was kept.
  }
}
