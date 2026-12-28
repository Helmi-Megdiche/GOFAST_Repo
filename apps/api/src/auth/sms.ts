import { Logger } from "@nestjs/common";
import { maskPhone } from "@fastgo/domain";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";

export abstract class SmsSender {
  /**
   * What an error means. `MailHeldError` or `ProviderRefusal`: the provider takes no message at all (down, quota, account refused), not
   * this message's fault; also a connection that never opened. A plain `NotSentError`: this message certainly did not leave. Anything
   * else: it may have left.
   * `ref`: the id of the row that asks for the message, what says two sends are the same message (as `Email.ref`).
   */
  abstract send(phone: string, text: string, ref: string): Promise<void>;
  /**
   * True while the provider takes no message at all: the worker then prepares none (a notice mints a new link each time). Left out by a
   * sender that never refuses.
   */
  held?(): boolean;
}

/** Sends nothing. Logs a masked phone, never the text (it holds a code). Refused in production by config. */
export class FakeSmsSender extends SmsSender {
  private readonly log = new Logger("FakeSms");
  override async send(phone: string): Promise<void> {
    this.log.log(`sms to ${maskPhone(phone)}`);
  }
}

/** A phone on the list goes to `inner`, any other to `other`, by default the fake: a test provider reaches the test phones only. */
export class AllowedSmsSender extends SmsSender {
  constructor(
    private readonly inner: SmsSender,
    private readonly allowed: ReadonlySet<string>,
    private readonly other: SmsSender = new FakeSmsSender(),
  ) {
    super();
  }

  override send(phone: string, text: string, ref: string): Promise<void> {
    return (this.allowed.has(phone) ? this.inner : this.other).send(phone, text, ref);
  }

  override held(): boolean {
    return this.inner.held?.() ?? false;
  }
}

const messages = { fr: fr.apiSms, ar: ar.apiSms, en: en.apiSms } as const;

export function codeText(locale: string, code: string, minutes: number, purpose?: string): string {
  const m = messages[locale as keyof typeof messages] ?? messages.fr;
  // BO-04: the caller reads this code to the agent, so the usual "do not share it" text would be wrong.
  const t = purpose === "customerPhone" ? m.phoneOrderCode : m.code;
  return t.replace("{code}", code).replace("{minutes}", String(minutes));
}
