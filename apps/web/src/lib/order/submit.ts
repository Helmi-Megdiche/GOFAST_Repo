import { consumeVerification } from "../data/otp";
import { AuthRequiredError, NetworkError, ServerError } from "../api/errors";
import { ordersPort } from "../data/index";
import type { OrderError } from "../data/orders";
import { now } from "./clock";
import { clearDraft, isDraftLocked, loadDraft, saveDraft, type OrderDraft } from "./draft";
import { forgetPhoneProof } from "./phone-proof";
import { buildOrderRequest, fingerprint } from "./request";

export type SubmitResult =
  | { status: "created"; code: string }
  | { status: "refused"; error: OrderError }
  | { status: "lost" }
  /**
   * 401: no session; the caller goes to sign-in and back. A guest keeps the draft; a session that
   * ended leaves it locked to its owner (GH-143), and nothing is sent while it is.
   */
  | { status: "signIn" }
  | { status: "incomplete" }
  /** Another tab changed the order since this tab showed it: nothing was sent, show what is saved. */
  | { status: "changed" };

/** An order exists for this key (placed here or in another tab): the draft is done. */
async function existingOrder(idempotencyKey: string): Promise<SubmitResult | null> {
  const code = await ordersPort().findOrderByKey(idempotencyKey);
  if (!code) return null;
  clearDraft(idempotencyKey);
  return { status: "created", code };
}

/**
 * Sends the order once (R202). The idempotency key comes from the draft; before the call the draft
 * records the attempt and the request fingerprint, so after a lost answer (even after a reload)
 * only a retry of the same payload is offered. The draft is cleared once the order exists.
 * A tab whose draft was cleared or replaced elsewhere never writes it back: it looks the order up.
 * A tab whose draft was changed elsewhere sends nothing ("changed") and shows the saved draft.
 */
export async function submitOrder(draft: OrderDraft): Promise<SubmitResult> {
  if (isDraftLocked(draft.idempotencyKey)) return { status: "signIn" };
  const stored = loadDraft();
  if (!stored || stored.idempotencyKey !== draft.idempotencyKey) {
    return (await existingOrder(draft.idempotencyKey)) ?? { status: "incomplete" };
  }

  const request = buildOrderRequest(draft, draft.termsAccepted);
  if (!request) return { status: "incomplete" };
  const print = fingerprint(request);
  const pending = stored.pendingSubmit ?? draft.pendingSubmit;
  if (pending && pending.fingerprint !== print) {
    return { status: "refused", error: "idempotencyConflict" };
  }
  // What this tab shows must be what is saved: a stale tab never sends (nor writes back) an order
  // that another tab has changed since, e.g. a new weight that needs a new price.
  const saved = buildOrderRequest(stored, stored.termsAccepted);
  if (!pending && (!saved || fingerprint(saved) !== print)) return { status: "changed" };

  const port = ordersPort();
  const attemptedAt = stored.submitAttemptedAt ?? draft.submitAttemptedAt ?? now();
  // A retry re-sends the stored bytes, never a new serialization (R202). The key is purged by the
  // server after keyLifetimeMs: a replay then would create a second order, so nothing is sent and
  // the existing "lost" message stays.
  const body = pending?.body ?? port.prepare(request);
  if (pending && port.keyLifetimeMs !== null && now() - attemptedAt > port.keyLifetimeMs) {
    return { status: "lost" };
  }

  saveDraft({
    ...stored,
    submitAttemptedAt: attemptedAt,
    expiresAt: stored.expiresAt,
    pendingSubmit: body === undefined ? { fingerprint: print } : { fingerprint: print, body },
  });

  let result;
  try {
    result = await port.createOrder(request, draft.idempotencyKey, body);
  } catch (error) {
    if (error instanceof NetworkError) return { status: "lost" };
    if (error instanceof AuthRequiredError) return { status: "signIn" };
    // 5xx or 429: the order may exist. Retrying with the same key and bytes is safe.
    if (error instanceof ServerError) return { status: "lost" };
    throw error;
  }

  if (result.status === "created") {
    consumeVerification({ channel: "sms", value: request.sender.phone });
    forgetPhoneProof();
    clearDraft();
    return { status: "created", code: result.code };
  }

  // The key is already used with another payload: the order exists, show it.
  if (result.error === "idempotencyConflict") {
    const found = await existingOrder(draft.idempotencyKey);
    if (found) return found;
  }

  // Refused: no order exists for this key, so the customer may change the draft again.
  // phoneNotVerified: the server no longer counts the code (CODE_VERIFIED_WINDOW_MS), so the draft
  // forgets it too and the code step (W20) is offered again instead of the same refusal. Any other
  // refusal comes before the server spends the proof: it is kept, no second SMS (RV-31).
  if (result.error === "phoneNotVerified") forgetPhoneProof();
  const latest = loadDraft() ?? draft;
  saveDraft({
    ...latest,
    pendingSubmit: null,
    verifiedPhone: result.error === "phoneNotVerified" ? null : latest.verifiedPhone,
  });
  return { status: "refused", error: result.error };
}

/**
 * After a lost answer, a new idempotency key is allowed only when the server proves that no order
 * exists for the old one. Returns the order code if it does exist (the draft is then cleared).
 */
export async function resolveLostSubmit(
  draft: OrderDraft,
): Promise<{ code: string } | { draft: OrderDraft }> {
  const code = await ordersPort().findOrderByKey(draft.idempotencyKey);
  if (code) {
    clearDraft(draft.idempotencyKey);
    return { code };
  }
  // The session ended meanwhile (GH-143): the attempt stays as it is for its owner (R202).
  if (isDraftLocked(draft.idempotencyKey)) return { draft };
  // Built on the saved copy of this attempt when there is one: what the refusal just changed (a
  // verified phone that no longer counts) is not undone by the tab's older copy.
  const stored = loadDraft();
  const base = stored && stored.idempotencyKey === draft.idempotencyKey ? stored : draft;
  return {
    draft: saveDraft({ ...base, idempotencyKey: crypto.randomUUID(), pendingSubmit: null }),
  };
}

// A refusal from the order code step (W20), shown by W15 after the client-side navigation.
// "unavailable": the account could not be read there. Kept in memory only: a reload shows W15
// without it, as after any other answer.
type HandOff = OrderError | "unavailable";
let handedOff: HandOff | null = null;

export function handOffRefusal(error: HandOff): void {
  handedOff = error;
}

export function peekRefusal(): HandOff | null {
  return handedOff;
}

export function clearRefusal(): void {
  handedOff = null;
}
