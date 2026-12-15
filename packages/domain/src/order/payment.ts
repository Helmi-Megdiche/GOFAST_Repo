export type PaymentCode = "cashPickup" | "cashDelivery" | "account";

/** R605 (GH-182): the modes paid in cash, by the sender at pickup or by the recipient at delivery. */
export const CASH_PAYMENT_MODES: readonly PaymentCode[] = Object.freeze([
  "cashPickup",
  "cashDelivery",
]);

/**
 * R605: a private customer with an unpaid return balance cannot order again in cash until it is settled. The balance is
 * read by the caller (millimes, a whole number, 0 or more); an account payment is never blocked by it. Which customers it
 * applies to (individuals only) is the caller's: R605 names the private customer.
 */
export function cashOrderBlocked(paymentMode: PaymentCode, balanceMillimes: number): boolean {
  if (!Number.isInteger(balanceMillimes) || balanceMillimes < 0)
    throw new Error(`cashOrderBlocked: balance ${balanceMillimes} is not millimes`);
  return CASH_PAYMENT_MODES.includes(paymentMode) && balanceMillimes > 0;
}
