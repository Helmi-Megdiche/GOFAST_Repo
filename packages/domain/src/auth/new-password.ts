import { PASSWORD_MIN_LENGTH } from "../order/constants";
import type { PasswordProblem } from "./password";

export type { PasswordProblem };

/**
 * `passwordProblem` for a form (SEC4, R101): the list of common passwords is fetched when a new password is checked, never with the page.
 * When it cannot be fetched the form lets the password go: the API applies the rule.
 */
export async function newPasswordProblem(
  password: string,
  own: { phone?: string | null; email?: string | null } = {},
): Promise<PasswordProblem | null> {
  if (password.length < PASSWORD_MIN_LENGTH) return "passwordTooShort";
  try {
    return (await import("./password")).passwordProblem(password, own);
  } catch {
    return null;
  }
}
