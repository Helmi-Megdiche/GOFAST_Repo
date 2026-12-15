/**
 * The Idempotency-Key of the contact form (R202): one per attempt. `current` makes the key on first
 * use and returns the same one for a retry (a lost answer, a 503, a 429, a refusal); `forget` is
 * called after a ticket is open (or a 409), so the next request gets a new key.
 */
export function createContactKey(make: () => string = () => crypto.randomUUID()) {
  let key: string | null = null;
  return {
    current: () => (key ??= make()),
    forget: () => {
      key = null;
    },
  };
}
