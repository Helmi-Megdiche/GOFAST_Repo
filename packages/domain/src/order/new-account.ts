/** What the database knows of the account that orders (R104, SEC3). The orders staff typed for it are not counted (an agent is the check), but one that was delivered makes it known. */
export type NewAccountFacts = {
  /** The company holds a contract approved by operations (R104); false for a private customer. */
  approved: boolean;
  /** At least one order was delivered, in full or in part. */
  delivered: boolean;
  /** Orders placed in the window, whatever became of them. */
  recent: number;
  /** Orders still `received`: neither an agent nor the system confirmed them. */
  waiting: number;
  /** Orders of the window to the recipient phone of this one. */
  toRecipient: number;
};
export type NewAccountLimits = {
  companyOrders: number;
  waitingOrders: number;
  recipientOrders: number;
};
/**
 * PROVISIONAL (SEC3, cahier silent), used by the API and named by the import page: the orders a company without an approved contract places in the
 * window, those that may wait for their confirmation before a first delivery, and those to one recipient phone in the window.
 */
export const NEW_ACCOUNT_LIMITS = {
  companyOrders: 10,
  waitingOrders: 3,
  recipientOrders: 5,
  windowHours: 24,
} as const;
export type NewAccountProblem =
  | { name: "parcel.cod_millimes" | "account"; reason: "contractRequired" }
  | { name: "account"; reason: "tooManyUnconfirmed" }
  | { name: "recipient.phone"; reason: "tooManyToRecipient" };

/** Why an order is refused to an account that is not known yet; null for a company with an approved contract. The first reason wins. */
export function newAccountProblem(
  order: { company: boolean; cod: boolean },
  facts: NewAccountFacts,
  limits: NewAccountLimits,
): NewAccountProblem | null {
  if (order.company && facts.approved) return null;
  if (order.company && order.cod)
    return { name: "parcel.cod_millimes", reason: "contractRequired" };
  if (order.company && facts.recent >= limits.companyOrders)
    return { name: "account", reason: "contractRequired" };
  if (!facts.delivered && facts.waiting >= limits.waitingOrders)
    return { name: "account", reason: "tooManyUnconfirmed" };
  if (facts.toRecipient >= limits.recipientOrders)
    return { name: "recipient.phone", reason: "tooManyToRecipient" };
  return null;
}
