/**
 * R202 GH-438: the first call of an Idempotency-Key wrote something and its answer was lost (409, field `request`, reason `answerLost`).
 * Each app's API client passes its answers through here: the screens get the known `request`/`busy`, on which every keyed write keeps its
 * key (so a second send writes nothing more), and the app's notice hears the signal and says what really happened.
 */
const listeners = new Set<() => void>();

/** Returns the way to stop listening. Nothing listens on the server, so a server read signals nobody. */
export function onAnswerLost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The body to hand to the caller: the same bytes, except for a lost answer. Only the body of a 409 is read. */
export function answerLostAsBusy(status: number, body: ArrayBuffer): ArrayBuffer {
  if (status !== 409) return body;
  let parsed: { error?: { fields?: { name?: unknown; reason?: unknown }[] } } | null;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return body;
  }
  const fields = parsed?.error?.fields;
  const lost =
    Array.isArray(fields) && fields.find((f) => f?.name === "request" && f.reason === "answerLost");
  if (!lost) return body;
  lost.reason = "busy";
  for (const listener of listeners) listener();
  return new TextEncoder().encode(JSON.stringify(parsed)).buffer;
}
