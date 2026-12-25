import { readTable } from "./mock-db";
import { STATUS_EVENTS, type AccountOrder, type Parcel, type StatusEvent } from "./order-model";

/** LIV-08 "reçu au client": cash the driver received on one mission, as the driver entered it. */
export type CashReceipt = {
  paidBy: "sender" | "recipient";
  /** Always the freight plus the COD. */
  amountMillimes: number;
  freightMillimes: number;
  codMillimes: number;
  paidAtUtc: string;
};

/**
 * Mock of the receipts, derived from the order: the freight paid in cash once the parcels are taken,
 * and what the recipient paid once a parcel is handed over. The mock has no cash entry by the driver.
 */
export function mockCashReceipts(order: AccountOrder, parcels: Parcel[]): CashReceipt[] {
  const events = Object.values(readTable<StatusEvent>(STATUS_EVENTS));
  /** When the last of these parcels reached `status`, null when none did. */
  const reached = (status: "taken" | "handed_over") =>
    events
      .filter(
        (e) =>
          e.subjectType === "parcel" &&
          e.toStatus === status &&
          parcels.some((p) => p.id === e.subjectId),
      )
      .map((e) => e.occurredAt)
      .sort()
      .at(-1) ?? null;
  const receipt = (
    paidBy: CashReceipt["paidBy"],
    freightMillimes: number,
    codMillimes: number,
    paidAtUtc: string | null,
  ): CashReceipt[] => {
    const amountMillimes = freightMillimes + codMillimes;
    return paidAtUtc && amountMillimes > 0
      ? [{ paidBy, amountMillimes, freightMillimes, codMillimes, paidAtUtc }]
      : [];
  };
  const cod = parcels
    .filter((p) => p.status === "handed_over")
    .reduce((sum, p) => sum + (p.codMillimes ?? 0), 0);
  return [
    ...receipt(
      "sender",
      order.paymentMode === "cashPickup" ? order.totalMillimes : 0,
      0,
      reached("taken"),
    ),
    ...receipt(
      "recipient",
      order.freightPayer === "recipient" ? order.totalMillimes : 0,
      cod,
      reached("handed_over"),
    ),
  ];
}
