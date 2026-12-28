import { Logger } from "@nestjs/common";
import { maskPhone } from "@fastgo/domain";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";

/** #733: what a message is, for the platform's daily ceiling. */
export type SmsKind = "code" | "notice" | "campaign";

export abstract class SmsSender {
  /**
   * What an error means. `MailHeldError` or `ProviderRefusal`: the provider takes no message at all (down, quota, account refused), not
   * this message's fault; also a connection that never opened. A plain `NotSentError`: this message certainly did not leave. Anything
   * else: it may have left.
   */
  abstract send(phone: string, text: string, kind: SmsKind): Promise<void>;
  /** #733: whether a message of this kind would be taken now; only a sender with a daily ceiling says no. */
  room?(kind: SmsKind): Promise<boolean>;
}

/** Sends nothing. Logs a masked phone, never the text (it holds a code). Refused in production by config. */
export class FakeSmsSender extends SmsSender {
  private readonly log = new Logger("FakeSms");
  override async send(phone: string): Promise<void> {
    this.log.log(`sms to ${maskPhone(phone)}`);
  }
}

const messages = { fr: fr.apiSms, ar: ar.apiSms, en: en.apiSms } as const;

export function codeText(locale: string, code: string, minutes: number, purpose?: string): string {
  const m = messages[locale as keyof typeof messages] ?? messages.fr;
  // BO-04: the caller reads this code to the agent, so the usual "do not share it" text would be wrong.
  const t = purpose === "customerPhone" ? m.phoneOrderCode : m.code;
  return t.replace("{code}", code).replace("{minutes}", String(minutes));
}
