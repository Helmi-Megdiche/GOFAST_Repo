import { Logger } from "@nestjs/common";

export type Email = {
  to: string;
  subject: string;
  text: string;
  lang: "fr" | "ar" | "en";
  /** Which share of the day's limit it may use: a code before an invitation, an invitation before a notice, a receipt last; a campaign has its own small share. */
  kind: "code" | "invitation" | "notice" | "receipt" | "campaign";
  /** The id of the row that asks for it: what says that two sends are the same message. */
  ref: string;
  /** RFC 8058: the address the unsubscribe button of a mailbox posts to. Campaigns only. */
  unsubscribeUrl?: string;
};

export abstract class EmailSender {
  /** Throws `NotSentError` when the message certainly did not leave; any other error means it may have. */
  abstract send(email: Email): Promise<void>;
}

/** Sends nothing. Logs one line without the address or the text. Refused in production by config. */
export class FakeEmailSender extends EmailSender {
  private readonly log = new Logger("FakeEmail");
  override async send(_email: Email): Promise<void> {
    this.log.log("e-mail not sent (fake provider)");
  }
}
