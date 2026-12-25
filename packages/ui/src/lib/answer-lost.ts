/**
 * R202 GH-438: the first call of an Idempotency-Key wrote something and its answer was lost (409, field `request`, reason `answerLost`).
 * Each app's API client passes its answers through here. The screens see a cut connection: they say that the write may have been saved, and
 * keep its key, so a second send writes nothing more. The app's notice hears the signal and says what really happened.
 */
const listeners = new Set<() => void>();

/** Returns the way to stop listening. Nothing listens on the server, so a server read signals nobody. */
export function onAnswerLost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Throws, like a cut connection, when the answer of a write says that the first one was lost. Only the body of a 409 is read.
 */
export function throwIfAnswerLost(status: number, body: ArrayBuffer): void {
  if (status !== 409) return;
  let fields: unknown;
  try {
    fields = (JSON.parse(new TextDecoder().decode(body)) as { error?: { fields?: unknown } } | null)
      ?.error?.fields;
  } catch {
    return;
  }
  const isLost = (f: { name?: unknown; reason?: unknown } | null) =>
    f?.name === "request" && f.reason === "answerLost";
  if (!Array.isArray(fields) || !fields.some(isLost)) return;
  for (const listener of listeners) listener();
  throw new Error("answer lost");
}
