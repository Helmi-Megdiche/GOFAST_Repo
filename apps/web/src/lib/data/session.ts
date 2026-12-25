import { DRAFT_KEY, lockDraft, unlockDraft } from "../order/draft";
import { dropPushSubscription } from "../pwa/push";
import { readJson, removeKey, writeJson } from "../storage";

/**
 * The mock session (one module, one key). It keeps only what the pages need to decide what to
 * show: account id, the signed-in user and role, kind, contract state, phone-verified flag and the masked phone for display.
 * Never the full phone, a password or a code. Never compare anything against maskedPhone.
 */
export type Session = {
  accountId: string;
  /** The person signed in: the account itself for a customer, a team member for a merchant (ADR-2). */
  userId: string;
  /** Merchant team role (H5); null for a customer. */
  role: "admin" | "user" | null;
  kind: "customer" | "merchant";
  contract: "validated" | "pending" | null;
  phoneVerified: boolean;
  maskedPhone: string;
};

export const SESSION_KEY = "fg.mock.session";

/** The Google sign-in in progress (lib/data/google.ts). Kept here so sign-out can clear it. */
export const GOOGLE_PENDING_KEY = "fg.mock.google.pending";

export function getSession(): Session | null {
  const value = readJson(SESSION_KEY) as Partial<Session> | null;
  if (
    !value ||
    typeof value.accountId !== "string" ||
    (value.kind !== "customer" && value.kind !== "merchant")
  ) {
    return null;
  }
  // An older session has no user or role: the account is the user; a merchant is its own admin.
  const role =
    value.role === "admin" || value.role === "user"
      ? value.role
      : value.kind === "merchant"
        ? "admin"
        : null;
  return {
    accountId: value.accountId,
    userId:
      typeof value.userId === "string" && value.userId !== "" ? value.userId : value.accountId,
    role: value.kind === "merchant" ? role : null,
    kind: value.kind,
    contract:
      value.contract === "validated" || value.contract === "pending" ? value.contract : null,
    phoneVerified: value.phoneVerified === true,
    maskedPhone: typeof value.maskedPhone === "string" ? value.maskedPhone : "",
  };
}

/** An individual customer: their own account (R105, IP02), not a company or a member of one. */
export function isIndividual(session: Session): boolean {
  return (
    session.kind === "customer" && session.role === null && session.userId === session.accountId
  );
}

/** True while somebody is signed in on this device, as far as the stored copy says. */
export function hasSessionCopy(): boolean {
  return getSession() !== null;
}

/**
 * Who is signed in, or null for a guest. Some API answers depend on it (the price grid, R206): what a
 * page load keeps of them is dropped when this value changes. Read at each use, so every way a session
 * changes counts, another tab's included.
 */
export function sessionOwner(): string | null {
  return getSession()?.userId ?? null;
}

export function setSession(session: Session): void {
  writeJson(SESSION_KEY, session);
}

let epoch = 0;
// Only when a person leaves: signed out here, account closed, or replaced. A session that expired is still theirs.
let departures = 0;
// Sign-ins seen by this tab (a new cookie, or another person), and who came with the last one.
let arrivals = 0;
let lastArrival: string | null = null;

/**
 * GH-143: call it before a request; the returned function says whether the person who asked has left
 * since. The API client asks it for every answer (lib/api/client.ts), so a late one reaches nobody.
 * A guest who signs in is the same person, and so is somebody whose session expired (their draft
 * waits, locked, and the R202 retry goes on). Somebody else who signed in since counts as the next
 * person even if their own session has expired too (GH-575).
 */
export function whoAsked(): () => boolean {
  const owner = sessionOwner();
  const at = departures;
  const arrivalsAt = arrivals;
  return () => {
    if (departures !== at) return true;
    const here = sessionOwner() ?? (arrivals !== arrivalsAt ? lastArrival : null);
    return owner !== null && here !== null && here !== owner;
  };
}

/**
 * GH-575: call it before a request; the returned function says whether a sign-in happened since, so
 * the answer speaks about an older cookie. Another tab's sign-in is seen when nobody was signed in.
 */
export function signedInSince(): () => boolean {
  const nobody = sessionOwner() === null;
  const at = arrivals;
  return () => arrivals !== at || (nobody && sessionOwner() !== null);
}

/** Moves each time a session ends here or another person takes it: an order code does not cross it. */
export function sessionEpoch(): number {
  return epoch;
}

/** Compared before and after an await: it changes when the session ends or another person signs in. */
export function sessionMark(): string {
  return `${epoch}:${getSession()?.accountId ?? ""}`;
}

/**
 * Api mode: the session the server just answered. Another person than the stored copy means the
 * order draft is not theirs (personal data and a phone_check_id, GH-125): it goes. A guest who
 * signs in keeps it. A draft locked by an ended session (GH-143) comes back to its owner and is
 * deleted for anyone else. `how` is "read" when the session is only read again (same cookie).
 */
export function adoptSession(session: Session, how: "signIn" | "read" = "signIn"): void {
  const previous = getSession();
  if (how === "signIn" || previous?.userId !== session.userId) {
    arrivals += 1;
    lastArrival = session.userId;
  }
  if (previous && previous.userId !== session.userId) {
    epoch += 1;
    departures += 1;
    removeKey(DRAFT_KEY);
    // The last person's notifications (IP02): the next one chooses for themselves.
    void dropPushSubscription();
  }
  unlockDraft(session.userId);
  setSession(session);
}

/** R104: the contract state the server just told about this person; the rest of the copy stays. Any other person's is ignored. */
export function updateContract(
  of: { userId: string; accountId: string },
  contract: Session["contract"],
): void {
  const copy = getSession();
  if (copy?.userId !== of.userId || copy.accountId !== of.accountId || copy.contract === contract)
    return;
  setSession({ ...copy, contract });
  window.dispatchEvent(new Event("storage"));
}

/** The same tab gets no "storage" event from its own write, so one is sent for use-session. */
function dropSessionCopy(): void {
  epoch += 1;
  removeKey(SESSION_KEY);
  removeKey(GOOGLE_PENDING_KEY);
  void dropPushSubscription();
  if (typeof window !== "undefined") window.dispatchEvent(new Event("storage"));
}

/**
 * Api mode, a 401: the cookie is the authority, so the display copy goes, and a Google sign-in left
 * half-way. The order draft is kept, hidden and locked to this person (GH-143, CMD-07); a copy with no
 * user to lock it to deletes it. Called only while a copy exists: a guest keeps their draft.
 */
export function expireSession(): void {
  const userId = getSession()?.userId;
  if (userId) lockDraft(userId);
  else removeKey(DRAFT_KEY);
  dropSessionCopy();
}

/**
 * Api mode: the session is ended on purpose (sign-out) or is not a web one (staff). Like signOut,
 * the order draft (personal data) goes too.
 */
export function clearSessionCopy(): void {
  departures += 1;
  removeKey(DRAFT_KEY);
  dropSessionCopy();
}

/**
 * Ends the session, forgets a Google sign-in left half-way and the order draft (it holds personal
 * data). The fg.mock.* tables are the "server": they are never touched.
 */
export function signOut(): void {
  epoch += 1;
  departures += 1;
  removeKey(SESSION_KEY);
  removeKey(GOOGLE_PENDING_KEY);
  removeKey(DRAFT_KEY);
  void dropPushSubscription();
}

/** Where a signed-in person lands when no safe ?next= was given: the client or the pro space. */
export function homeFor(session: Session): "/compte" | "/pro" {
  return session.kind === "merchant" ? "/pro" : "/compte";
}

/** R104: "Compte client" only for a merchant whose contract is validated. */
export function canPayOnAccount(session: Session | null): boolean {
  return session?.kind === "merchant" && session.contract === "validated";
}
