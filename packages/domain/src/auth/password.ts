import { toLatinDigits } from "../digits";
import { PASSWORD_MIN_LENGTH } from "../order/constants";
import { normalizePhone } from "../phone";
import { COMMON_PASSWORDS } from "./common-passwords";

export type PasswordProblem = "passwordTooShort" | "passwordTooEasy";

let common: ReadonlySet<string> | undefined;

/** "aaaaaaaaaa", "1234567890" (0 follows 9), "abcdefghij", and the same runs backwards. */
function isRun(value: string): boolean {
  const codes = Array.from(value, (c) => c.codePointAt(0) as number);
  const follows = (a: number, b: number) => b === a + 1 || (a === 0x39 && b === 0x30);
  const each = (test: (a: number, b: number) => boolean) =>
    codes.every((code, i) => i === 0 || test(codes[i - 1] as number, code));
  return each((a, b) => a === b) || each(follows) || each((a, b) => follows(b, a));
}

/**
 * The one rule of a new password (SEC4, R101), for the API and the forms: the length, then what is tried first: a common password, one
 * character repeated, a plain run, the account's own phone or the name of its e-mail (a caller gives those it knows).
 * PROVISIONAL, security pass 31 Dec 2026, cahier silent. A password already in use is not checked again.
 */
export function passwordProblem(
  password: string,
  own: { phone?: string | null; email?: string | null } = {},
): PasswordProblem | null {
  if (password.length < PASSWORD_MIN_LENGTH) return "passwordTooShort";
  const value = password.toLowerCase();
  common ??= new Set(COMMON_PASSWORDS.trim().split(/\s+/));
  if (common.has(value) || isRun(value)) return "passwordTooEasy";
  const phone = own.phone ? normalizePhone(own.phone) : null;
  const typed = toLatinDigits(value)
    .replace(/[\s+-]/g, "")
    .replace(/^00/, "");
  if (phone && (typed === phone.slice(1) || typed === phone.slice(4))) return "passwordTooEasy";
  const email = own.email?.trim().toLowerCase();
  if (email && [email, email.split("@")[0]].includes(value.trim())) return "passwordTooEasy";
  return null;
}
