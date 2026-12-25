import { Logger } from "@nestjs/common";
import { maskPhone } from "@fastgo/domain";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };

export abstract class SmsSender {
  /** Throws `NotSentError` when the message certainly did not leave; any other error means it may have. */
  abstract send(phone: string, text: string): Promise<void>;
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
