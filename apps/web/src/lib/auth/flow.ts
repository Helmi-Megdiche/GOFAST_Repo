/**
 * The sign-up, reset or Google step in progress, kept in memory only (never in storage or the URL):
 * the sign-up password stays in React-side memory and is lost on reload, which sends the visitor
 * back to the form (plan, amendment "never persist password or code").
 */
export type AuthFlow =
  | {
      kind: "signUp";
      account: {
        kind: "customer" | "merchant";
        name: string;
        phone: string;
        email: string;
        password: string;
        /** PRO-01: a merchant's, only when typed. */
        taxNumber?: string;
        billingAddress?: string;
      };
      next: string;
      /** The proof from the api's verify step (never stored, lost on reload). */
      phoneCheckId?: string;
    }
  | { kind: "reset"; phone: string; next: string; phoneCheckId?: string }
  | { kind: "googleEmail"; next: string }
  | { kind: "googlePhone"; phone: string; next: string }
  /**
   * Google on the api (ESP-09): the ID token, in this variable only (never storage, URL or log).
   * `linkRequired`: a known e-mail, the code was sent by SMS to the phone of its account.
   * Otherwise a new person: `phone` is typed on W22, then verified (purpose googlePhone).
   */
  | {
      kind: "googleToken";
      credential: string;
      linkRequired: boolean;
      phone?: string;
      /** The phone proof was refused (spent or expired): W22 says so and asks again. */
      proofInvalid?: boolean;
      next: string;
    };

let current: AuthFlow | null = null;
let startedAt = 0;

/** A Google ID token is good for about an hour: the flow holding it is dropped after 50 minutes. */
export const GOOGLE_FLOW_TTL_MS = 50 * 60_000;

export function startFlow(flow: AuthFlow): void {
  current = flow;
  startedAt = Date.now();
}

export function currentFlow(): AuthFlow | null {
  if (current?.kind === "googleToken" && Date.now() - startedAt > GOOGLE_FLOW_TTL_MS) {
    current = null;
  }
  return current;
}

export function endFlow(): void {
  current = null;
}

let holders = 0;
let handoff = false;

/** Call just before moving to the next page of the Google flow: that page lets the token stay. */
export function handoffGoogleFlow(): void {
  handoff = true;
}

/**
 * A page that needs the Google token calls this on mount and the returned function on unmount. When
 * the last page lets go without a planned hop (`handoffGoogleFlow`), the person left the flow: the
 * token is dropped. The check runs after the current task, so a strict-mode remount keeps it.
 */
export function holdGoogleFlow(): () => void {
  holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders -= 1;
    if (handoff) {
      handoff = false;
      return;
    }
    setTimeout(() => {
      if (holders === 0 && current?.kind === "googleToken") current = null;
    }, 0);
  };
}

/** One message for the next sign-in screen, in memory only (the token expired mid-flow). */
let notice: "expired" | null = null;
export const setGoogleNotice = (value: "expired"): void => {
  notice = value;
};
export const googleNotice = (): "expired" | null => notice;
export const clearGoogleNotice = (): void => {
  notice = null;
};

/** Changes the Google step in progress (the phone typed, a refused proof). A no-op for any other step. */
export function patchGoogleFlow(patch: {
  phone?: string | undefined;
  proofInvalid?: boolean;
}): void {
  if (current?.kind === "googleToken") current = { ...current, ...patch };
}

/**
 * The e-mail typed at sign-up, which no code has confirmed yet, so no account has it: kept for the
 * e-mail screen. In memory only (never storage or the URL), for that account.
 */
let typed: { accountId: string; email: string } | null = null;
export const holdTypedEmail = (accountId: string, email: string): void => {
  typed = { accountId, email: email.trim() };
};
export const typedEmail = (accountId: string): string =>
  typed?.accountId === accountId ? typed.email : "";
