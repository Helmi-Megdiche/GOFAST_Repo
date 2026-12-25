import { AsyncLocalStorage } from "node:async_hooks";

/**
 * R202 (GH-438): the keyed call a handler runs for. `Db.run` marks its key in every transaction that writes. `uncertain`: the
 * answer of a COMMIT was lost. `open` turns false when the handler has ended: work it left behind (a timer, a late write) is
 * not the call's, and must not be refused because the key is gone.
 */
export type KeyedCall = { scope: string; token: string; uncertain: boolean; open: boolean };

export const keyedCall = new AsyncLocalStorage<KeyedCall>();

/**
 * The call running now lost the answer of a COMMIT: its rows may be there. What they point at (an uploaded file) must stay, since the
 * retry is told that the first call wrote.
 */
export const commitUnknown = (): boolean => keyedCall.getStore()?.uncertain ?? false;
