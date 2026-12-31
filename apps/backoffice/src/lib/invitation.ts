import type { components } from "@fastgo/contract";
import { newPasswordProblem, type PasswordProblem } from "@fastgo/domain";
import QRCode from "qrcode";
import type { ApiClient } from "./api";
import type { RawAnswer } from "./sign-in";

// ADM7 (T60): the invitation page. The token stays in the hash and goes out in a body, never in a URL.

export type InvitationSetup = components["schemas"]["StaffInvitationSetup"];

/** The token of `#<token>`, within the contract's length; anything else is no token. */
export function tokenFromHash(hash: string): string | null {
  const token = hash.replace(/^#/, "");
  return token.length >= 20 && token.length <= 200 ? token : null;
}

export const secretGroups = (secret: string): string => (secret.match(/.{1,4}/g) ?? []).join(" ");

export type FormProblems = {
  password?: "required" | PasswordProblem;
  confirm?: "mismatch";
  code?: "codeInvalid";
};
/** `email`: the invited person's, which is not a password (SEC4, R101: the rule of every new password). */
export async function formProblems(
  password: string,
  confirm: string,
  code: string,
  email: string,
): Promise<FormProblems | null> {
  const problems: FormProblems = {
    password:
      password === "" ? "required" : ((await newPasswordProblem(password, { email })) ?? undefined),
    confirm: confirm !== password ? "mismatch" : undefined,
    code: /^\d{6}$/.test(code) ? undefined : "codeInvalid",
  };
  return Object.values(problems).some(Boolean) ? problems : null;
}

export type InvitationOutcome =
  | { kind: "ok" | "gone" | PasswordProblem | "codeInvalid" | "unavailable" }
  | { kind: "wait"; seconds: number };

/** The refusals shared by the two calls; `ok` is for the caller's success status. */
export function acceptOutcome(answer: RawAnswer): InvitationOutcome {
  if (!answer) return { kind: "unavailable" };
  if (answer.status === 200 || answer.status === 204) return { kind: "ok" };
  if (answer.status === 404) return { kind: "gone" };
  if (answer.status === 429) {
    const seconds = Number.parseInt(answer.headers.get("Retry-After") ?? "", 10);
    // As sign-in does: a minute when the header is missing or unreadable.
    return { kind: "wait", seconds: Number.isFinite(seconds) ? Math.max(1, seconds) : 60 };
  }
  if (answer.status === 422) {
    const fields = (answer.body as { error?: { fields?: { reason?: string }[] } } | undefined)
      ?.error?.fields;
    for (const kind of ["passwordTooShort", "passwordTooEasy"] as const)
      if (fields?.some((f) => f.reason === kind)) return { kind };
    if (fields?.some((f) => f.reason === "invalid")) return { kind: "codeInvalid" };
  }
  return { kind: "unavailable" };
}

export async function openInvitation(
  client: ApiClient,
  token: string,
): Promise<{ answer: RawAnswer; setup?: InvitationSetup }> {
  try {
    const { data, error, response } = await client.POST("/v1/staff/invitations/open", {
      body: { token },
    });
    return {
      answer: { status: response.status, headers: response.headers, body: error },
      setup: data,
    };
  } catch {
    return { answer: null };
  }
}

export async function acceptInvitation(
  client: ApiClient,
  body: components["schemas"]["StaffInvitationAccept"],
): Promise<RawAnswer> {
  try {
    const { error, response } = await client.POST("/v1/staff/invitations/accept", { body });
    return { status: response.status, headers: response.headers, body: error };
  } catch {
    return null;
  }
}

/** The quiet zone of a QR code, in modules (ISO 18004). */
const QUIET = 4;

/** The QR code of a text as one SVG path, drawn here: the secret never leaves the browser. */
export function qrPath(text: string): { size: number; path: string } {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: "M" });
  let path = "";
  for (let y = 0; y < modules.size; y++)
    for (let x = 0; x < modules.size; x++)
      if (modules.data[y * modules.size + x]) path += `M${x + QUIET} ${y + QUIET}h1v1h-1z`;
  return { size: modules.size + 2 * QUIET, path };
}
