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
