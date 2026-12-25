import { AsyncLocalStorage } from "node:async_hooks";

/**
 * R202 (GH-438): the keyed call a handler runs for. `Db.run` marks its key in every transaction that writes. `uncertain`: the
 * answer of a COMMIT was lost. `open` turns false when the handler has ended: work it left behind (a timer, a late write) is
 * not the call's, and must not be refused because the key is gone.
 */
export type KeyedCall = { scope: string; token: string; uncertain: boolean; open: boolean };

export const keyedCall = new AsyncLocalStorage<KeyedCall>();

/** Errors of a COMMIT whose answer was lost: most routes have a key, a public one (the files of a driver application) has none. */
const lostCommits = new WeakSet<object>();

/** `Db.run` only: the COMMIT that failed with this error may have reached the server. */
export function commitLost(error: unknown): void {
  const call = keyedCall.getStore();
  if (call) call.uncertain = true;
  if (typeof error === "object" && error) lostCommits.add(error);
}

/**
 * The COMMIT behind this error, or an earlier one of the keyed call, lost its answer: its rows may be there. What they point at (an
 * uploaded file) must stay.
 */
export const commitUnknown = (error?: unknown): boolean =>
  (keyedCall.getStore()?.uncertain ?? false) ||
  (typeof error === "object" && error !== null && lostCommits.has(error));
