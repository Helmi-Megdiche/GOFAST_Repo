/** SUI-08: how long the key of a call request lives, and how long "your phone is about to ring" stays on screen. */
export const CALL_KEY_LIFE_MS = 60_000;

export type CallKey = { key: string; madeAtMs: number };

/**
 * The key to send: the kept one while it is young, so that a retry after a lost answer rings nobody twice; else a new one, because a
 * later tap asks for a new call (the same key would replay the first answer and ring nobody).
 */
export function callKey(kept: CallKey | null, nowMs: number, make: () => string): CallKey {
  // a negative age is a clock moved back: nothing says how old the key is
  const age = kept ? nowMs - kept.madeAtMs : -1;
  return kept && age >= 0 && age < CALL_KEY_LIFE_MS ? kept : { key: make(), madeAtMs: nowMs };
}
