import type { components, paths } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import { ORDER_SPACES } from "../account/order-space";
import { CREDIT_NOTE_NUMBER, INVOICE_NUMBER } from "../data/invoice-model";
import type { InvoiceDetail, InvoiceResult, InvoiceRow } from "../data/invoices";
import type { InvoicesPort } from "../data/ports";
import type { createApiClient } from "./client";
import { AuthRequiredError, ServerError, traceIdOf } from "./errors";

type Client = ReturnType<typeof createApiClient>;
type Summary = components["schemas"]["InvoiceSummary"];
type Detail = components["schemas"]["InvoiceDetail"];
type Note = components["schemas"]["InvoiceCreditNote"];

/**
 * ESP-05 (APP-06): the customer's invoices on the real API (C04, C05). Money: every read is `no-store`, nothing is kept here and no
 * mock row comes from this file (RV-28). The API gives a customer no payment date or mode and the list no order codes: none is invented.
 */
const NO_STORE = { cache: "no-store" } as const;
const PAGE = 100;
/** A list is followed to its end or refused: never a cut list shown as the whole one. */
const MAX_PAGES = 100;

type Query = NonNullable<paths["/v1/invoices"]["get"]["parameters"]["query"]>;

/** `from` and `to` of GET /v1/invoices are Africa/Tunis dates, both included: the month's own days. */
function monthDates(month: string): { from: string; to: string } {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, number, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${last}` };
}

function fail(status: number, error: unknown): never {
  if (status === 401) throw new AuthRequiredError();
  throw new ServerError(traceIdOf(error));
}

const notesOf = (invoice: { credit_notes?: Note[] }): Note[] => invoice.credit_notes ?? [];

/** MER2: what only a merchant's monthly invoice carries. */
const monthlyOf = (invoice: Summary | Detail) =>
  invoice.period
    ? {
        period: invoice.period,
        ...(invoice.due_on ? { dueOn: invoice.due_on } : {}),
        overdue: invoice.overdue === true,
      }
    : {};

const rowsOf = (invoice: Summary): InvoiceRow[] => [
  {
    kind: "invoice",
    number: invoice.number,
    issuedAt: invoice.issued_at,
    orderCodes: [],
    status: invoice.status,
    totalMillimes: invoice.total_millimes,
    invoiceNumber: null,
    ...monthlyOf(invoice),
  },
  ...notesOf(invoice).map((note): InvoiceRow => ({
    kind: "creditNote",
    number: note.number,
    issuedAt: note.issued_at,
    orderCodes: [],
    status: null,
    totalMillimes: note.total_millimes,
    invoiceNumber: invoice.number,
  })),
];

export function createApiInvoices(client: Client, locale: Locale = "fr"): InvoicesPort {
  const creditNotePdf = (id: string) => `/v1/credit-notes/${id}/pdf?lang=${locale}`;

  async function readPage(query: Query) {
    const { data, error, response } = await client.GET("/v1/invoices", {
      ...NO_STORE,
      params: { query },
    });
    if (!response.ok || !data) fail(response.status, error);
    return data;
  }

  /** Every page in turn, until `stop` answers. */
  async function walk(stop: (items: Summary[]) => boolean, filter: Query = {}): Promise<void> {
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data: Awaited<ReturnType<typeof readPage>> = await readPage({
        ...filter,
        limit: PAGE,
        ...(cursor ? { cursor } : {}),
      });
      cursor = data.next_cursor;
      if (stop(data.items) || !cursor) return;
    }
    throw new ServerError(null);
  }

  function detailOf(invoice: Detail): InvoiceDetail {
    // A credit note lowers what is due as a payment does: only what is due below the credited total was paid (else the receipt is a 409).
    const credited = notesOf(invoice).reduce((sum, note) => sum + note.total_millimes, 0);
    const ttn = invoice.el_fatoora;
    return {
      number: invoice.number,
      issuedAt: invoice.issued_at,
      status: invoice.status,
      dueMillimes: invoice.due_millimes,
      paidAt: null,
      paymentMode: null,
      buyer: {
        name: invoice.buyer.name,
        address: invoice.buyer.address,
        taxNumber: invoice.buyer.tax_number,
      },
      orderCodes: [...new Set(invoice.lines.map((line) => line.tracking_number))],
      lines: invoice.lines.map((line) => ({
        orderCode: line.tracking_number,
        kind: line.kind,
        parcelIndex: line.parcel_index,
        service: line.service,
        netMillimes: line.net_millimes,
        discountMillimes: line.discount_millimes ?? null,
        ...(line.surcharges?.length
          ? { surcharges: line.surcharges.map(({ code, millimes }) => ({ code, millimes })) }
          : {}),
        vatRate: line.vat_rate,
      })),
      netMillimes: invoice.net_millimes,
      vatMillimes: invoice.vat_millimes,
      stampMillimes: invoice.stamp_millimes,
      totalMillimes: invoice.total_millimes,
      ttn: ttn?.status === "accepted" && ttn.ttn_reference ? { id: ttn.ttn_reference } : null,
      creditNotes: notesOf(invoice).map((note) => ({
        number: note.number,
        issuedAt: note.issued_at,
        totalMillimes: note.total_millimes,
        pdfHref: creditNotePdf(note.id),
      })),
      pdfHref: `/v1/invoices/${invoice.id}/pdf?lang=${locale}`,
      receiptHref:
        invoice.due_millimes < Math.max(invoice.total_millimes - credited, 0)
          ? `/v1/invoices/${invoice.id}/receipt?lang=${locale}`
          : null,
      ...monthlyOf(invoice),
    };
  }

  async function getInvoice(number: string): Promise<InvoiceResult> {
    const found = (await readPage({ number })).items.find((item) => item.number === number);
    if (!found) return { status: "notFound" };
    const { data, error, response } = await client.GET("/v1/invoices/{id}", {
      ...NO_STORE,
      params: { path: { id: found.id } },
    });
    if (response.status === 404) return { status: "notFound" };
    if (!response.ok || !data) fail(response.status, error);
    return { status: "found", kind: "invoice", invoice: detailOf(data) };
  }

  /** The API has no read of a credit note for a customer: it is found on the invoice that carries it. */
  async function getCreditNote(number: string): Promise<InvoiceResult> {
    let result: InvoiceResult = { status: "notFound" };
    await walk((items) =>
      items.some((invoice) => {
        const note = notesOf(invoice).find((n) => n.number === number);
        if (!note) return false;
        result = {
          status: "found",
          kind: "creditNote",
          creditNote: {
            number: note.number,
            issuedAt: note.issued_at,
            totalMillimes: note.total_millimes,
            invoiceNumber: invoice.number,
            pdfHref: creditNotePdf(note.id),
          },
        };
        return true;
      }),
    );
    return result;
  }

  return {
    kind: "api",

    async page(_session, { month, cursor }) {
      const data = await readPage({
        limit: ORDER_SPACES.merchant.pageSize,
        ...(month ? monthDates(month) : {}),
        ...(cursor ? { cursor } : {}),
      });
      return { rows: data.items.flatMap(rowsOf), nextCursor: data.next_cursor };
    },

    async companyDue() {
      let due = 0;
      await walk(
        (items) => {
          due += items.reduce((sum, invoice) => sum + invoice.due_millimes, 0);
          return false;
        },
        { status: ["unpaid", "partial"] },
      );
      return due;
    },

    async list() {
      const rows: InvoiceRow[] = [];
      const readDue = async () => {
        const { data, error, response } = await client.GET("/v1/me/balance", NO_STORE);
        if (!response.ok || !data) fail(response.status, error);
        return data.amount_due_millimes;
      };
      const [dueMillimes] = await Promise.all([
        readDue(),
        walk((items) => {
          rows.push(...items.flatMap(rowsOf));
          return false;
        }),
      ]);
      rows.sort((a, b) => b.issuedAt.localeCompare(a.issuedAt) || b.number.localeCompare(a.number));
      return { rows, dueMillimes };
    },

    async get(_session, number) {
      if (INVOICE_NUMBER.test(number)) return getInvoice(number);
      if (CREDIT_NOTE_NUMBER.test(number)) return getCreditNote(number);
      return { status: "notFound" };
    },
  };
}
