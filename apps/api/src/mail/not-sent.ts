/**
 * Thrown by an SMS or e-mail sender when it is certain that the message did not leave (the provider was not reached, or it refused). Any
 * other error, such as a timeout, says nothing: a job that must never send twice (FIN-07) tries again only after this one.
 */
export class NotSentError extends Error {
  override readonly name = "NotSentError";
}
