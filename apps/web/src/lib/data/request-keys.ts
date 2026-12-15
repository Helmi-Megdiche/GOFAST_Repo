/**
 * An Idempotency-Key per attempt (ADR-6, RV-39). The same request sent again after a lost answer or a
 * cut reuses its key, so it is saved once; after a success the key is forgotten, so the same text sent
 * later is a new request with a new key (the API would replay the first answer and write nothing).
 */
export function createRequestKeys(mint: () => string = () => crypto.randomUUID()) {
  const keys = new Map<string, string>();
  return {
    keyFor(fingerprint: string): string {
      const known = keys.get(fingerprint);
      if (known) return known;
      const key = mint();
      keys.set(fingerprint, key);
      return key;
    },
    forget(fingerprint: string): void {
      keys.delete(fingerprint);
    },
  };
}
