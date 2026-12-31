import type { Locale } from "@fastgo/i18n";
import { newPasswordProblem, normalizePhone } from "@fastgo/domain";
import {
  findByEmail,
  findByPhone,
  findTeamMemberByPhone,
  personLocale,
  sessionFor,
  sessionForMember,
  teamMember,
} from "./accounts";
import { mockDelay } from "./delay";
import { FIXTURE_PASSWORD } from "./fixtures/accounts";
import { consumeVerification, isTargetVerified, sendCode, type SendResult } from "./otp";
import { clearPendingGoogle } from "./google";
import { setSession, type Session } from "./session";

/** Mock of POST /v1/auth/sign-in (ESP-01). */
/** `locale` is the language saved on the account (R902), applied at sign-in. */
export type SignInResult =
  { status: "ok"; session: Session; locale: Locale } | { status: "invalidCredentials" };

/**
 * Same answer for a wrong password and an unknown account (decision 16), so the form cannot be
 * used to find out who has an account.
 */
export async function signIn(identifier: string, password: string): Promise<SignInResult> {
  await mockDelay();
  const byPhone = normalizePhone(identifier) ? findTeamMemberByPhone(identifier) : null;
  const account = normalizePhone(identifier) ? findByPhone(identifier) : findByEmail(identifier);
  // A merchant signs in as a member of the company: a removed holder has no session (MER6).
  const member =
    byPhone ?? (account?.kind === "merchant" ? teamMember(account.id, account.id) : null);
  const session = member
    ? sessionForMember(member)
    : account && account.kind !== "merchant"
      ? sessionFor(account)
      : null;
  if (!session || password !== FIXTURE_PASSWORD) return { status: "invalidCredentials" };
  setSession(session);
  // A Google sign-in left half-way must not finish later on top of this session.
  clearPendingGoogle();
  return {
    status: "ok",
    session,
    locale: personLocale(session),
  };
}

/**
 * "Mot de passe oublié" (W21): always sends through the same path, whether or not the phone has an
 * account, so the answer and the limits are identical (decision 16).
 */
export function requestPasswordReset(phone: string): Promise<SendResult> {
  return sendCode({ channel: "sms", value: phone }, "reset");
}

export type NewPasswordResult =
  { status: "ok" } | { status: "tooShort" } | { status: "tooEasy" } | { status: "notVerified" };

/** New password after W21 and W20 (proposed step, not in the mockup). */
export async function setNewPassword(phone: string, password: string): Promise<NewPasswordResult> {
  await mockDelay();
  const target = { channel: "sms", value: phone } as const;
  if (!isTargetVerified(target, "reset")) return { status: "notVerified" };
  const problem = await newPasswordProblem(password, { phone });
  if (problem) return { status: problem === "passwordTooShort" ? "tooShort" : "tooEasy" };
  consumeVerification(target);
  // The mock does not store passwords: an unknown phone gets the same answer and nothing changes.
  return { status: "ok" };
}
