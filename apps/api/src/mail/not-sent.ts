/**
 * Thrown by an SMS or e-mail sender when it is certain that the message did not leave (the provider was not reached, or it refused). Any
 * other error, such as a timeout, says nothing: a job that must never send twice (FIN-07) tries again only after this one.
 */
export class NotSentError extends Error {
  override readonly name: string = "NotSentError";
}

/** Nothing left, and it is not this message's fault: a job counts no try for it and tries later. SMS and e-mail alike. */
export class MailHeldError extends NotSentError {
  override readonly name: string = "MailHeldError";
}

/** #733: our own ceiling of SMS a day is full. It raises its own alert, so no job takes it for a fault of the provider. */
export class SmsCapError extends MailHeldError {
  override readonly name: string = "SmsCapError";
}

/** `quota`: no more messages to give today; `refused`: the account or the key; `busy`: not now. */
export type RefusalReason = "quota" | "refused" | "busy";

/** The SMS or e-mail provider takes no message at all for now. */
export class ProviderRefusal extends MailHeldError {
  override readonly name: string = "ProviderRefusal";
  constructor(readonly reason: RefusalReason) {
    super(`provider: ${reason}`);
  }
}
