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
 */
export abstract class CallBridge {
  /** Throws `NotSentError` when the call certainly did not start; any other error means it may have. */
  abstract connect(request: CallRequest): Promise<void>;
}

/** Rings nobody. Logs masked numbers. Refused in production by config. */
export class FakeCallBridge extends CallBridge {
  private readonly log = new Logger("FakeCall");
  override async connect(request: CallRequest): Promise<void> {
    this.log.log(`call from ${maskPhone(request.from)} to ${maskPhone(request.to)}`);
  }
}
