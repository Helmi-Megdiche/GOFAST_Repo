import { Logger } from "@nestjs/common";
import { maskPhone } from "@fastgo/domain";

/** SUI-07: a notice of the "Suivi" chapter, the same whichever channel carries it. */
export type Notice = {
  phone: string;
  /** A key of the `apiSms` catalog. */
  template:
    | "tracking"
    | "departure"
    | "deliveryFailed"
    | "deliveryFailedFinal"
    | "delivered"
    | "slotChosen";
  locale: "fr" | "ar" | "en";
  /** What fills the template's `{...}`. */
  params: Record<string, string>;
  /** The template filled: the SMS. */
  text: string;
};
/** What a notice is made from: an outbox row. */
export type NoticeRow = {
  topic: string;
  payload: { order_id?: string; start_at?: string; end_at?: string };
};

/**
 * A provider sends approved templates with parameters, not free text: `template`, `locale` and `params`. `reference` is the
 * outbox row id. After `validSeconds` the provider must drop the message, so that the SMS sent then is not a second copy.
 */
export type WhatsappMessage = Notice & { reference: string; validSeconds: number };

export abstract class WhatsappSender {
  /** Throws `NotSentError` when the message certainly did not leave; any other error means it may have. */
  abstract send(message: WhatsappMessage): Promise<void>;
  /**
   * What the provider reported for a reference. A reference it never received is not "delivered": a worker stopped between
   * the claim of a row and its send asks for one, and the SMS must follow.
   */
  abstract state(reference: string): Promise<"sent" | "delivered" | "failed">;
}

/** Sends nothing and reports everything delivered. Logs a masked phone, never the text. Refused in production by config. */
export class FakeWhatsappSender extends WhatsappSender {
  private readonly log = new Logger("FakeWhatsapp");
  override async send(message: WhatsappMessage): Promise<void> {
    this.log.log(`whatsapp to ${maskPhone(message.phone)}`);
  }
  override async state(): Promise<"delivered"> {
    return "delivered";
  }
}
