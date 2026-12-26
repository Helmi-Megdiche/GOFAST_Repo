import type { components, paths } from "@fastgo/contract";

// INV5 FIN-05: the filters of A21 live in the address: `mode` (the Mode filter of the mockup) and `facture` (the invoice number the side form
// is prefilled with). Pure, like invoices-filters.ts.

export type PaymentMethod = components["schemas"]["PaymentMethod"];
export type PaymentMethodRead = components["schemas"]["PaymentMethodRead"];
export type PaymentStatus = components["schemas"]["PaymentStatus"];
const METHOD_RECORD: Record<PaymentMethod, true> = { cash: true, transfer: true, check: true };
/** The modes a person may enter. */
export const PAYMENT_METHODS = Object.keys(METHOD_RECORD) as PaymentMethod[];
const READ_METHOD_RECORD: Record<PaymentMethodRead, true> = { ...METHOD_RECORD, codOffset: true };
/** Every mode a payment can be read with, `codOffset` included (FIN-08): the Mode filter. */
export const PAYMENT_METHODS_READ = Object.keys(READ_METHOD_RECORD) as PaymentMethodRead[];

export type PaymentFilters = { method: PaymentMethodRead | null; invoice: string };
export type PaymentQuery = NonNullable<paths["/v1/payments"]["get"]["parameters"]["query"]>;

export function parsePaymentFilters(params: URLSearchParams): PaymentFilters {
  const mode = params.get("mode");
  return {
    method: PAYMENT_METHODS_READ.find((m) => m === mode) ?? null,
    invoice: (params.get("facture") ?? "").trim().toUpperCase(),
  };
}

export const paymentQuery = (f: PaymentFilters): PaymentQuery =>
  f.method ? { method: f.method } : {};

export function paymentFiltersToSearch(f: PaymentFilters): string {
  const params = new URLSearchParams();
  if (f.method) params.set("mode", f.method);
  if (f.invoice) params.set("facture", f.invoice);
  return params.toString();
}
