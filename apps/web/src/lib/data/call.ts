import { mockOrderDriver } from "./delivery-driver";
import type { Session } from "./session";

/** SUI-08: a masked call to the driver. The answers of a call and the mock. */
export type CallRefusal =
  "failed" | "tooMany" | "callClosed" | "callLimit" | "noPhone" | "callNotStarted" | "callUnknown";
export type CallResult = "ringing" | CallRefusal;

/** The same request may be sent again, with the same key: nothing says a call was placed. */
export const canRetryCall = (result: CallResult): boolean =>
  result === "failed" || result === "tooMany" || result === "callNotStarted";

/** Mock of POST /v1/orders/{id}/calls: rings nobody, open while the driver is on the way. */
export async function mockCallDriver(session: Session, code: string): Promise<CallResult> {
  const driver = await mockOrderDriver(session, code);
  if (!driver) return "failed";
  return driver.canCall ? "ringing" : "callClosed";
}
