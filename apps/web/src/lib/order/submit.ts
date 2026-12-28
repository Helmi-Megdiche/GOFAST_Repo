import { usesApi } from "../api/domains";
import { consumeVerification } from "../data/otp";
import { hasSessionCopy, sessionEpoch, sessionOwner, whoAsked } from "../data/session";
import { AuthRequiredError, NetworkError, ServerError } from "../api/errors";
import { orderAccountPort, ordersPort, pricingPort, sharedAuthPort } from "../data/index";
import type { OrderError } from "../data/orders";
import { now } from "./clock";
import { clearDraft, isDraftLocked, loadDraft, saveDraft, type OrderDraft } from "./draft";
import { forgetPhoneProof } from "./phone-proof";
import { rememberKey, rememberPlaced } from "./placed-here";
import { quoteDesk } from "./quotes";
import { buildOrderRequest, fingerprint } from "./request";

export type LostCause = "server" | "limited";

export type SubmitResult =
  | { status: "created"; code: string }
  | { status: "refused"; error: OrderError }
  /** `cause`: an answer came back, but it does not say whether the order exists. "limited": a 429 (#733). */
  | { status: "lost"; cause?: LostCause }
  /**
   * 401: no session; the caller goes to sign-in and back. A guest keeps the draft; a session that
   * ended leaves it locked to its owner (GH-143), and nothing is sent while it is.
   */
  | { status: "signIn" }
  /** The account could not be read before the first send: nothing was sent. */
  | { status: "unavailable" }
  | { status: "incomplete" }
  /** Another tab changed the order since this tab showed it: nothing was sent, show what is saved. */
  | { status: "changed" }
  /** The person signed out while the order was sent: the caller does nothing. */
  | { status: "left" };

/** An order exists for this key (placed here or in another tab): the draft is done. */
async function existingOrder(idempotencyKey: string): Promise<SubmitResult | null> {
  const code = await ordersPort().findOrderByKey(idempotencyKey);
  if (!code) return null;
  if (ordersPort().kind === "api" && !hasSessionCopy()) rememberPlaced(code);
  clearDraft(idempotencyKey);
  return { status: "created", code };
}

/**
 * An answer came back but does not say whether the order exists. It is not a network cut, and the
 * draft says so after a reload too. Written only while this attempt is still the saved one: a
 * cleared draft is never written back.
 */
function unknownOutcome(attempt: OrderDraft, cause: LostCause = "server"): SubmitResult {
  if (attempt.pendingSubmit && loadDraft()?.idempotencyKey === attempt.idempotencyKey) {
    saveDraft({ ...attempt, pendingSubmit: { ...attempt.pendingSubmit, cause } });
  }
  return { status: "lost", cause };
}

/**
 * CMD-03 (api): the 201 of a guest sets the cookie of the light account; it is read here so W16
 * shows the order. A replay sets none (R202). The order exists: nothing here may hide it.
 */
async function openGuestSession(code: string): Promise<void> {
  try {
    await sharedAuthPort().refreshSession();
  } catch {
    // Read again by the next page.
  }
  if (!hasSessionCopy()) rememberPlaced(code);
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
  // Who the API will take this order from: the cookie says it, not the copy, and a dead session with a
  // proof is a guest there, never a 401. Asked before the draft is read: another tab may change it.
  const copy = sessionOwner();
  // GH-143: the API client drops the answer of somebody who signed out since; what is done about it
  // must not move the screen of who comes next either. The order, if it was sent, is on the server
  // once and in that person's list at their next sign-in.
  const departed = whoAsked();
  const epoch = sessionEpoch();
  // Also when the session expired and another order was started here since. No draft at all is not
  // that: another tab cleared it, and the order may have been made.
  const left = () => {
    if (departed()) return true;
    if (sessionEpoch() === epoch) return false;
    const held = loadDraft();
    return held !== null && held.idempotencyKey !== draft.idempotencyKey;
  };
  let sender = copy;
  if (ordersPort().kind === "api") {
    const live = await orderAccountPort().signedInUser();
    if (left()) return { status: "left" };
    if (live === undefined) {
      const waiting = (loadDraft() ?? draft).pendingSubmit;
      return waiting ? { status: "lost", cause: waiting.cause } : { status: "unavailable" };
    }
    // The session ended or changed under this tab (GH-143).
    if (copy !== null && live !== copy) return { status: "signIn" };
    sender = live;
  }
  const stored = loadDraft();
  if (!stored || stored.idempotencyKey !== draft.idempotencyKey) {
    return (await existingOrder(draft.idempotencyKey)) ?? { status: "incomplete" };
  }

  const request = buildOrderRequest(draft, draft.termsAccepted);
  if (!request) return { status: "incomplete" };
  const print = fingerprint(request);
  const pending = stored.pendingSubmit ?? draft.pendingSubmit;
  const port = ordersPort();
  const differs = pending != null && pending.fingerprint !== print;
  if (differs) {
    if (port.kind !== "api") return { status: "refused", error: "idempotencyConflict" };
    // RV-39: no lookup route there. Only a replay of what was sent says what happened to the key.
    if (pending.body === undefined) return { status: "lost", cause: pending.cause };
  }
  // What this tab shows must be what is saved: a stale tab never sends (nor writes back) an order
  // that another tab has changed since, e.g. a new weight that needs a new price.
  const saved = buildOrderRequest(stored, stored.termsAccepted);
  if (!pending && (!saved || fingerprint(saved) !== print)) return { status: "changed" };
  // R205: whatever screen sends it, a first send never carries a price the customer has not accepted.
  if (!pending && stored.acceptedQuoteId !== stored.quote?.id) {
    return { status: "refused", error: "quoteNotAccepted" };
  }

  const attemptedAt = stored.submitAttemptedAt ?? draft.submitAttemptedAt ?? now();
  // A retry re-sends the stored bytes, never a new serialization (R202). The key is purged by the
  // server after keyLifetimeMs: a replay then would create a second order, so nothing is sent and
  // the existing "lost" message stays.
  const body = pending?.body ?? port.prepare(request);
  if (pending && port.keyLifetimeMs !== null && now() - attemptedAt > port.keyLifetimeMs) {
    return { status: "lost" };
  }

  // R202: a retry goes out as whoever sent the first attempt, or its refusal proves nothing.
  const owner = pending ? (pending.owner === undefined ? sender : pending.owner) : sender;
  // Sent as an account that is not the one signed in now: that account signs in first.
  if (owner !== null && owner !== sender) return { status: "signIn" };
  // A guest who signed in since: the order, if any, is the light account's, so no cookie is sent.
  const asGuest = owner === null && sender !== null;

  const attempt = {
    ...stored,
    submitAttemptedAt: attemptedAt,
    expiresAt: stored.expiresAt,
    pendingSubmit: {
      // What was sent, not what this tab shows.
      fingerprint: pending?.fingerprint ?? print,
      ...(body === undefined ? {} : { body }),
      owner,
    },
  };
  saveDraft(attempt);

  let result;
  try {
    result = await port.createOrder(request, draft.idempotencyKey, body, asGuest);
    if (left()) return { status: "left" };
  } catch (error) {
    if (left()) return { status: "left" };
    if (error instanceof NetworkError) return { status: "lost" };
    if (error instanceof AuthRequiredError) return { status: "signIn" };
    // 5xx, 429 or 409 STATE_CONFLICT: the order may exist. Retrying with the same key and bytes is
    // safe.
    if (error instanceof ServerError)
      return unknownOutcome(attempt, error.reason === "server" ? "server" : "limited");
    throw error;
  }

  if (result.status === "created") {
    consumeVerification({ channel: "sms", value: request.sender.phone });
    forgetPhoneProof();
    // Not the draft of somebody who signed in during the send.
    const held = loadDraft();
    if (!held || held.idempotencyKey === draft.idempotencyKey) clearDraft();
    if (port.kind === "api") rememberKey(draft.idempotencyKey, result.code);
    if (asGuest) rememberPlaced(result.code);
    if (port.kind === "api" && !hasSessionCopy()) await openGuestSession(result.code);
    return { status: "created", code: result.code };
  }

  // RV-39 (api): KEY_REUSED means an order holds this key, and a replay refused before the key was
  // looked up proves nothing. The attempt stays as it is; the customer checks their orders.
  if (
    port.kind === "api" &&
    (result.error === "idempotencyConflict" || (pending && result.keyUnchecked))
  ) {
    return unknownOutcome(attempt);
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
  // GH-158: the server no longer takes this quote. It is marked expired, so it is never sent again
  // (a new price comes first, also after a retry or the code step) and no cache gives it back.
  // CMD-10: a code the order was refused for comes off, and its quote is dead too.
  const promoRefused = result.error === "promoInvalid";
  const dead = (result.error === "quoteExpired" || promoRefused) && usesApi("pricing");
  if (dead) {
    quoteDesk.forget();
    pricingPort().forgetCatalog();
  }
  // The person signed out during the send, and somebody else may have started an order: the draft is
  // never written back (their name, phone and addresses are in it).
  const latest = loadDraft();
  if (latest?.idempotencyKey !== draft.idempotencyKey)
    return { status: "refused", error: result.error };
  let quote = latest.quote;
  if (dead && quote) {
    quote = { ...quote, expiresAt: new Date(now()).toISOString() };
    // The dead quote stays the one of this draft, so W15 opens and asks the new price.
    if (promoRefused && quote.api) quote = { ...quote, api: { ...quote.api, promoCode: null } };
  }
  saveDraft({
    ...latest,
    ...(promoRefused ? { promoCode: null, promoNotice: "invalid" as const } : {}),
    pendingSubmit: null,
    quote,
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
  // RV-39 (api): an attempt still waiting for its answer has no proof either way, and one cleared or
  // replaced in another tab is over: it never comes back under a new key.
  if (ordersPort().kind === "api" && (base !== stored || stored.pendingSubmit)) {
    return { draft: base };
  }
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
