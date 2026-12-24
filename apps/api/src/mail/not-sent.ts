/**
 * Thrown by an SMS or e-mail sender when it is certain that the message did not leave (the provider was not reached, or it refused). Any
 * other error, such as a timeout, says nothing: a job that must never send twice (FIN-07) tries again only after this one.
 */
export class NotSentError extends Error {
  override readonly name: string = "NotSentError";
}

/** Nothing left, and it is not this message's fault: a job counts no try for it, stops its pass and tries later. */
export class MailHeldError extends NotSentError {
  override readonly name: string = "MailHeldError";
}

/** `quota`: no more messages to give today; `refused`: the account or the key; `busy`: not now. */
export type RefusalReason = "quota" | "refused" | "busy";

/** The e-mail provider takes no message at all for now. */
export class ProviderRefusal extends MailHeldError {
  override readonly name: string = "ProviderRefusal";
  constructor(readonly reason: RefusalReason) {
    super(`e-mail provider: ${reason}`);
  }
}
