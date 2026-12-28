import { Logger } from "@nestjs/common";
import { maskPhone } from "@fastgo/domain";

/** SUI-08: one masked call. Both numbers are for the provider only: never logged, stored or answered. */
export type CallRequest = {
  /** Rung first. */
  from: string;
  /** Rung once `from` answers, then joined to it. */
  to: string;
  /** The id of the `core.masked_calls` row. */
  reference: string;
  maxSeconds: number;
};

/**
 * A telephony provider that rings `from`, then `to`, and joins them (a call-back bridge): both see the platform's number. A real provider
 * is one subclass. An adapter must never record the call, and must cut it after `maxSeconds`.
 *
 * To decide before a real provider: the recipient's number is typed by the customer and nobody has proved it, and any 8-digit Tunisian
 * number passes the format check, special-rate ranges included. So the allowed number ranges and a daily cap of calls for the whole
 * platform are needed.
 */
export abstract class CallBridge {
  /**
   * Throws `NotSentError` when the call certainly did not start; any other error means it may have. `signal` fires at the service's time
   * limit: an adapter passes it to its request, so that nothing keeps running.
   */
  abstract connect(request: CallRequest, signal: AbortSignal): Promise<void>;
}

/** Rings nobody. Logs masked numbers. Refused in production by config. */
export class FakeCallBridge extends CallBridge {
  private readonly log = new Logger("FakeCall");
  override async connect(request: CallRequest): Promise<void> {
    this.log.log(`call from ${maskPhone(request.from)} to ${maskPhone(request.to)}`);
  }
}
