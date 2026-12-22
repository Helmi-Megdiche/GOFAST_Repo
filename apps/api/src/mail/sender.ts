import { Logger } from "@nestjs/common";

export type Email = { to: string; subject: string; text: string };

export abstract class EmailSender {
  abstract send(email: Email): Promise<void>;
}

/** Sends nothing. Logs one line without the address or the text. Refused in production by config. */
export class FakeEmailSender extends EmailSender {
  private readonly log = new Logger("FakeEmail");
  override async send(_email: Email): Promise<void> {
    this.log.log("e-mail not sent (fake provider)");
  }
}
