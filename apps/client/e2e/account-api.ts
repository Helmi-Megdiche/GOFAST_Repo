import { createHash } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n/locales";
import { fakeApi, me, signIn, type Answer } from "./helpers";
import { funnelReply } from "../../web/e2e/funnel-api";
import { office, saved, type SavedAddress, type SavedRecipient } from "./order-api";

/** The account screens of the app (XC13) on a faked `/v1`, typed on the contract. Fake data only. */

type Ticket = components["schemas"]["TicketDetail"];

export const ORDER_CODE = "FG-7K4M-2QXP";
export const INVOICE_ID = "00000000-0000-4000-8000-000000000700";
export const INVOICE = "FAC-2026-0000001";
export const CREDIT_NOTE = "AV-2026-0000001";

export const ticket = (over: Partial<Ticket> = {}): Ticket => ({
  ref: "T-2041",
  order_code: ORDER_CODE,
  category: "delay",
  state: "open",
  created_at: "2026-10-20T09:00:00Z",
  updated_at: "2026-10-21T09:00:00Z",
  found_on: null,
  found_time: null,
  report_delay_hours: 48,
  answer_hours: 48,
  reopenable_until: null,
  messages: [
    {
      id: "00000000-0000-4000-8000-000000000801",
      author: "client",
      body: "Le colis est en retard.",
      created_at: "2026-10-20T09:00:00Z",
      attachments: [],
    },
  ],
  ...over,
});

/** Paid, then partly credited. */
export const invoice = (): components["schemas"]["InvoiceSummary"] => ({
  id: INVOICE_ID,
  number: INVOICE,
  issued_at: "2026-10-28T09:00:00Z",
  customer_id: "a1",
  net_millimes: 8_000,
  vat_millimes: 1_520,
  stamp_millimes: null,
  total_millimes: 9_520,
  due_millimes: 0,
  status: "paid",
  credit_notes: [
    {
      id: "00000000-0000-4000-8000-000000000701",
      number: CREDIT_NOTE,
      issued_at: "2026-10-29T09:00:00Z",
      total_millimes: 2_000,
    },
  ],
});

const invoiceDetail = (): components["schemas"]["InvoiceDetail"] => ({
  ...invoice(),
  buyer: { name: "Amel B.", address: "12 rue de Rome", tax_number: null },
  lines: [
    {
      order_id: "00000000-0000-4000-8000-000000000001",
      tracking_number: ORDER_CODE,
      kind: "freight",
      parcel_index: null,
      service: "standard",
      net_millimes: 8_000,
      vat_rate: 1_900,
    },
  ],
});

/** A real ALTCHA challenge, small enough to be solved at once. */
function challenge() {
  const salt = `e2e?expires=${Math.floor(Date.now() / 1000) + 600}&`;
  return {
    algorithm: "SHA-256",
    challenge: createHash("sha256").update(`${salt}42`).digest("hex"),
    maxnumber: 100,
    salt,
    signature: "e2e",
  };
}

export async function accountApi(page: Page, locale: Locale = "fr") {
  const api = await fakeApi(page);
  api.setAccount(me(locale));
  const book = {
    addresses: [office()] as SavedAddress[],
    recipients: [saved(1)] as SavedRecipient[],
  };
  const tickets: Ticket[] = [];
  const summary = ({ ref, order_code, category, state, created_at, updated_at }: Ticket) => ({
    ref,
    order_code,
    category,
    state,
    created_at,
    updated_at,
  });
  /** The routes of one claim, whose path holds its reference. */
  const serve = (claim: Ticket) => {
    const path = `/v1/tickets/${claim.ref}`;
    api.answers[`GET ${path}`] = () => ({ status: 200, body: claim });
    api.answers[`POST ${path}/messages`] = (call) => {
      claim.messages.push({
        id: "00000000-0000-4000-8000-000000000802",
        author: "client",
        body: (call.body as { message: string }).message,
        created_at: "2026-10-22T09:00:00Z",
        attachments: [],
      });
      return { status: 201 };
    };
    api.answers[`POST ${path}/reopen`] = () => {
      Object.assign(claim, { state: "open", reopenable_until: null });
      return { status: 200, body: claim };
    };
  };
  const addClaim = (claim: Ticket) => {
    tickets.push(claim);
    serve(claim);
    return claim;
  };
  let uploads = 0;

  Object.assign(api.answers, {
    "GET /v1/services": () => funnelReply("GET /v1/services", null) as Answer,
    "GET /v1/me/addresses": () => ({ status: 200, body: book.addresses }),
    "GET /v1/me/recipients": () => ({ status: 200, body: book.recipients }),
    "POST /v1/me/addresses": (call) => {
      const next = office({
        ...(call.body as Partial<SavedAddress>),
        id: "00000000-0000-4000-8000-000000000601",
      });
      book.addresses.push(next);
      serveAddress(next.id);
      return { status: 201, body: next };
    },
    "GET /v1/orders": () => ({
      status: 200,
      body: {
        items: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            tracking_number: ORDER_CODE,
            service: "standard",
            created_at: "2026-10-19T09:00:00Z",
            status: "delivered",
          },
        ],
        next_cursor: null,
      },
    }),
    "GET /v1/tickets": () => ({
      status: 200,
      body: { items: tickets.map(summary), next_cursor: null },
    }),
    "POST /v1/ticket-attachments": (call) => {
      const n = ++uploads;
      const name = /filename="([^"]+)"/.exec(String(call.body))?.[1] ?? `file-${n}`;
      return {
        status: 201,
        body: {
          id: `00000000-0000-4000-8000-${String(900 + n).padStart(12, "0")}`,
          name,
          content_type: name.endsWith(".pdf") ? "application/pdf" : "image/jpeg",
          size_bytes: 100,
        },
      };
    },
    "POST /v1/tickets": (call) => {
      const body = call.body as { order_code: string; category: string; message: string };
      addClaim(ticket({ ref: "T-2042", order_code: body.order_code, category: body.category }));
      return { status: 201, body: { ref: "T-2042" } };
    },
    "GET /v1/invoices": () => ({ status: 200, body: { items: [invoice()], next_cursor: null } }),
    [`GET /v1/invoices/${INVOICE_ID}`]: () => ({ status: 200, body: invoiceDetail() }),
    "GET /v1/me/balance": () => ({
      status: 200,
      body: { return_balance_millimes: 0, amount_due_millimes: 0 },
    }),
    [`GET /v1/invoices/${INVOICE_ID}/pdf`]: () => ({ status: 200, body: "invoice" }),
    [`GET /v1/invoices/${INVOICE_ID}/receipt`]: () => ({ status: 409 }),
    "GET /v1/captcha-challenges": () => ({ status: 200, body: challenge() }),
    "POST /v1/contact-requests": () => ({
      status: 201,
      body: { reference: "C-1001", received_at: "2026-10-22T09:00:00Z", receipt_email: true },
    }),
  } satisfies typeof api.answers);

  /** PUT and DELETE of one saved address. */
  function serveAddress(id: string) {
    const at = () => book.addresses.findIndex((a) => a.id === id);
    const update = (call: { body: unknown }): Answer => {
      Object.assign(book.addresses[at()]!, call.body);
      return { status: 200, body: book.addresses[at()] };
    };
    api.answers[`PUT /v1/me/addresses/${id}`] = update;
    api.answers[`PATCH /v1/me/addresses/${id}`] = update;
    api.answers[`DELETE /v1/me/addresses/${id}`] = () => {
      book.addresses.splice(at(), 1);
      return { status: 204 };
    };
  }
  for (const address of book.addresses) serveAddress(address.id);
  for (const recipient of book.recipients)
    api.answers[`DELETE /v1/me/recipients/${recipient.id}`] = () => {
      book.recipients.splice(0, 1);
      return { status: 204 };
    };

  return { ...api, book, tickets, addClaim };
}

/** Signed in, then the screen at `path` (without the language). */
export async function openSignedIn(page: Page, path: string, locale: Locale = "fr") {
  await signIn(page, locale);
  await page.goto(`/${locale}${path}`);
}

/** The session ends where the person stands, as after a 401: the copy goes and the screens are told. */
export const endSession = (page: Page) =>
  page.evaluate(() => {
    localStorage.removeItem("fg.mock.session");
    window.dispatchEvent(new Event("storage"));
  });

export const storage = (page: Page) =>
  page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));

/** A PNG of 2 x 2 pixels, as the camera would give a picture. */
export async function picture(page: Page) {
  const url = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    canvas.getContext("2d")!.fillRect(0, 0, 2, 2);
    return canvas.toDataURL("image/png");
  });
  expect(url).toContain("data:image/png");
  return {
    name: "IMG.png",
    mimeType: "image/png",
    buffer: Buffer.from(url.split(",")[1]!, "base64"),
  };
}
