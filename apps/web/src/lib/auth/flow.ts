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

export function startFlow(flow: AuthFlow): void {
  current = flow;
}

export function currentFlow(): AuthFlow | null {
  return current;
}

export function endFlow(): void {
  current = null;
}

/** Changes the Google step in progress (the phone typed, a refused proof). A no-op for any other step. */
export function patchGoogleFlow(patch: {
  phone?: string | undefined;
  proofInvalid?: boolean;
}): void {
  if (current?.kind === "googleToken") current = { ...current, ...patch };
}
