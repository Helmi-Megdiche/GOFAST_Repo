import type { components } from "@fastgo/contract";
import type { Page, Request } from "@playwright/test";
import type { Call } from "./helpers";

// BO-12 R801-R804 T30: a small stateful /v1 for the claims (A15, A16), typed on the contract, plugged in `fakeApi({ handlers })`. It answers
// for one signed-in role, as the API would (can_act, credit and phone). Fake names and phones only.

export type Ticket = components["schemas"]["StaffTicket"];
export type Template = components["schemas"]["TicketTemplate"];
type Note = components["schemas"]["StaffTicketCreditNote"];
type Reply = { status: number; body?: unknown } | "abort";

export const INVOICE = "dd1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01";
export const INVOICE_2 = "dd1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d02";
const ORDER = "ee1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e01";
export const PHOTO = "ff1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0f01";
export const SIGNATURE = "ff1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0f02";

export const STAFF = [
  { id: "acc-agent", name: "Lina", role: "agent" },
  { id: "acc-customer_service", name: "Nadia B.", role: "customer_service" },
  { id: "acc-operations", name: "Omar", role: "operations" },
] as const;
const staffRef = (id: string) => {
  const person = STAFF.find((s) => s.id === id)!;
  return { id: person.id, name: person.name };
};

type Attachment = components["schemas"]["TicketAttachment"];
export type ContactFile = NonNullable<NonNullable<Ticket["contact"]>["file"]>;
/** An upload as the API holds it: unsent until a message takes it, then internal when that message is a note. */
export type Upload = Attachment & { sent: boolean; internal: boolean; bytes: Buffer };

/** The file of the contact request T-2030, not yet scanned. */
export const contactFile = (over: Partial<ContactFile> = {}): ContactFile => ({
  id: "file-contact",
  name: "recu-envoi.pdf",
  content_type: "application/pdf",
  size_bytes: 48_000,
  state: "unscanned",
  ...over,
});

const HOUR = 3_600_000;
/** Found before this day: after R801's delay, taken only with a reason. */
const LATE_BEFORE = "2026-12-20";
/**
 * The time of these tests, for the answers and for the page: noon in Tunis. On the real clock, an answer due in 25 minutes reads "Demain" from
 * 23:35 on, and the queue test failed every night.
 */
export const NOW = new Date("2026-12-22T11:00:00Z");
const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

const error = (status: number, code: string, reason?: string, name = "x"): Reply => ({
  status,
  body: {
    error: {
      code,
      message: "SERVER TEXT, never shown",
      fields: reason ? [{ name, reason }] : [],
      trace_id: "tr-e2e",
    },
  },
});

let messageId = 0;
const message = (
  author: "client" | "staff" | "contact",
  author_name: string,
  body: string,
  internal = false,
) => ({
  id: `msg-${++messageId}`,
  author,
  author_name,
  internal,
  body,
  created_at: iso(-HOUR),
  attachments: [] as Attachment[],
});

type Stored = Ticket & { notes: Note[] };

function ticket(ref: string, over: Partial<Stored> = {}): Stored {
  // R801: a damage or a loss states when it was found and has a date to report by.
  const dated = (over.category ?? "damage") === "damage" || over.category === "loss";
  return {
    ref,
    category: "damage",
    priority: "normal",
    state: "open",
    assignee: null,
    answer_due_at: iso(30 * HOUR),
    created_at: iso(-20 * HOUR),
    updated_at: iso(-HOUR),
    reopenable_until: null,
    found_on: dated ? "2026-12-21" : null,
    found_time: dated ? "14:20" : null,
    report_due_at: dated ? iso(26 * HOUR) : null,
    report_delay_hours: over.category === "contact" ? null : 48,
    late_reason: null,
    can_act: true,
    customer: { name: "Amel B.", phone: "+21622123456", locale: "fr" },
    order: {
      id: ORDER,
      code: "FG-Q2PV-6XKB",
      status: "delivered",
      declared_value_millimes: 120_000,
      delivered_at: iso(-22 * HOUR),
      driver_name: "Sami",
    },
    contact: null,
    messages: [message("client", "Amel B.", "Le colis est arrivé ouvert.\nUn article est abîmé.")],
    notes: [],
    ...over,
  };
}

function seed(): Stored[] {
  return [
    ticket("T-2044", {
      category: "loss",
      // Older than the question: no date stated, nothing delivered.
      found_on: null,
      found_time: null,
      report_due_at: null,
      priority: "critical",
      answer_due_at: iso(25 * 60_000),
      customer: { name: "Boutique Nour", phone: "+21623123456", locale: "ar" },
      order: {
        id: ORDER,
        code: "FG-3WNA-9TZD",
        status: "in_transit",
        declared_value_millimes: 620_000,
        delivered_at: null,
        driver_name: null,
      },
    }),
    ticket("T-2041", {
      priority: "high",
      assignee: staffRef("acc-agent"),
      answer_due_at: iso(-HOUR),
    }),
    ticket("T-2039", {
      category: "billing",
      assignee: staffRef("acc-agent"),
      customer: { name: "Maison Rim", phone: null, locale: "en" },
      order: {
        id: ORDER,
        code: "FG-R9XT-4MLA",
        status: "delivered",
        declared_value_millimes: null,
        delivered_at: iso(-200 * HOUR),
        driver_name: "Sami",
      },
    }),
    ticket("T-2036", { category: "other", assignee: staffRef("acc-operations") }),
    ticket("T-2030", {
      category: "contact",
      customer: null,
      order: null,
      contact: {
        request_type: "claim",
        name: "Hedi K.",
        phone: "+21624123456",
        email: "hedi@fastgo.example",
        tracking_code: "FG-7K4M-2QXP",
        has_file: true,
        file: contactFile(),
      },
      messages: [message("contact", "Hedi K.", "Mon colis n'est pas arrivé.")],
    }),
    ticket("T-1990", { state: "archived", answer_due_at: null }),
  ];
}

export function claimsApi(
  initialRole: string,
  options: { pageSize?: number; invoices?: number } = {},
) {
  const invoiceCount = options.invoices ?? 1;
  const state = {
    role: initialRole,
    tickets: seed(),
    templates: [
      {
        id: "tpl-1",
        title: "Accusé de réception",
        body_fr: "Bonjour, nous avons bien reçu votre demande.",
        body_ar: "مرحبا، لقد توصلنا بطلبك.",
        body_en: null,
        active: true,
      },
      {
        id: "tpl-2",
        title: "Ancien texte",
        body_fr: "Ancien.",
        body_ar: null,
        body_en: null,
        active: false,
      },
    ] as Template[],
    /** One-off faults: the message is stored but its answer is lost. */
    loseMessage: 0,
    /** The next POST /v1/credit-notes is refused with this reason. */
    refuseCredit: null as string | null,
    /** The next PATCH of a ticket is done and its answer is lost. */
    loseChange: false,
    /** The next PATCH of a ticket gets this answer. */
    refuseChange: null as Reply | null,
    replays: new Map<string, Reply>(),
    uploads: new Map<string, Upload>(),
    /** Every upload request, with its key and the name it carried. */
    uploadRequests: [] as { key: string; name: string; type: string }[],
    /** Every request for the bytes of a file. */
    opened: [] as string[],
    /** The next upload is refused: [status, reason]. */
    refuseUpload: null as [number, string] | null,
    /** One-off faults: the file is stored but the answer is lost. */
    loseUpload: 0,
    /** Uploads wait for this before they answer. */
    holdUpload: null as Promise<void> | null,
    /** What the antivirus says of an unscanned contact file at its first opening. */
    scan: "clean" as "clean" | "infected" | "down",
  };
  const find = (ref: string) => state.tickets.find((t) => t.ref === ref);
  const acts = () =>
    ["operations", "agent", "customer_service", "admin"].includes(state.role) === true;
  const me = () => `acc-${state.role}`;
  const canAct = (t: Stored) =>
    acts() &&
    t.state !== "archived" &&
    (state.role !== "agent" || t.assignee === null || t.assignee.id === me());
  const left = (t: Stored) =>
    Math.max(
      0,
      (t.order?.declared_value_millimes ?? 100_000) -
        t.notes.reduce((sum, n) => sum + n.total_millimes, 0),
    );
  const invoices = (t: Stored) =>
    [INVOICE, INVOICE_2].slice(0, invoiceCount).map((id, index) => ({
      id,
      number: `FAC-2026-000000${index + 7}`,
      creditable_millimes: Math.max(
        0,
        (index === 0 ? 90_000 : 40_000) -
          t.notes.filter((n) => n.invoice_id === id).reduce((s, n) => s + n.total_millimes, 0),
      ),
    }));

  const view = (t: Stored): Ticket => {
    const { notes, ...rest } = t;
    const reads = ["management", "operations", "customer_service", "accountant", "admin"];
    return {
      ...rest,
      can_act: canAct(t),
      customer:
        t.customer && !acts() ? { ...t.customer, phone: null } : (t.customer as Ticket["customer"]),
      credit:
        t.customer && t.order && reads.includes(state.role)
          ? {
              cap_millimes: t.order.declared_value_millimes ?? 100_000,
              left_millimes: left(t),
              invoices: invoices(t),
              credit_notes: notes,
            }
          : null,
    };
  };

  /** What GET /v1/tickets/{id} would give the customer (T30): no internal note. */
  const customerView = (ref: string) =>
    find(ref)!
      .messages.filter((m) => !m.internal)
      .map((m) => ({ author: m.author, body: m.body, files: m.attachments.map((a) => a.name) }));

  const inView = (t: Stored, name: string) => {
    if (name === "archived") return t.state === "archived";
    if (name === "resolved") return t.state === "resolved";
    const open = t.state === "open" || t.state === "to_complete";
    if (name === "mine") return open && t.assignee?.id === me();
    if (name === "due_soon")
      return (
        open && t.answer_due_at !== null && Date.parse(t.answer_due_at) - NOW.getTime() < 4 * HOUR
      );
    return open;
  };

  function queue(search: URLSearchParams): Reply {
    const seen = state.tickets.filter((t) => t.category !== "contact" || acts());
    const rows = seen.filter(
      (t) =>
        inView(t, search.get("view") ?? "open") &&
        (!search.get("category") || t.category === search.get("category")) &&
        (!search.get("priority") || t.priority === search.get("priority")),
    );
    const size = options.pageSize ?? 50;
    const from = Number(search.get("cursor") ?? 0);
    const count = (name: string) => seen.filter((t) => inView(t, name)).length;
    return {
      status: 200,
      body: {
        items: rows.slice(from, from + size).map((t) => ({
          ref: t.ref,
          category: t.category,
          priority: t.priority,
          state: t.state,
          customer_name: t.customer?.name ?? t.contact?.name ?? null,
          order_code: t.order?.code ?? null,
          declared_value_millimes: t.order?.declared_value_millimes ?? null,
          assignee: t.assignee,
          answer_due_at: t.answer_due_at,
          created_at: t.created_at,
          updated_at: t.updated_at,
        })),
        next_cursor: from + size < rows.length ? String(from + size) : null,
        counts: {
          open: count("open"),
          mine: count("mine"),
          due_soon: count("due_soon"),
          resolved: count("resolved"),
        },
      },
    };
  }

  function keyed(call: Call, run: () => Reply): Reply {
    const key = call.headers["idempotency-key"];
    if (!key) return error(400, "VALIDATION_FAILED", "required");
    const replay = state.replays.get(key);
    if (replay) return replay;
    const reply = run();
    if (reply !== "abort" && reply.status < 300) state.replays.set(key, reply);
    return reply;
  }

  function addMessage(t: Stored, call: Call): Reply {
    const body = call.body as {
      message: string;
      internal?: boolean;
      awaits_client?: boolean;
      attachment_ids?: string[];
    };
    const reply = keyed(call, () => {
      if (t.state === "archived") return error(409, "STATE_CONFLICT", "archived");
      if (!canAct(t)) return error(403, "ACCESS_DENIED");
      if (!body.internal && t.contact) return error(422, "RULE_REFUSED", "noClientChannel");
      if (!body.internal && t.state === "resolved") return error(409, "STATE_CONFLICT", "resolved");
      const files = (body.attachment_ids ?? []).map((id) => state.uploads.get(id));
      if (files.some((f) => !f || f.sent))
        return {
          status: 422,
          body: {
            error: {
              code: "RULE_REFUSED",
              message: "SERVER TEXT, never shown",
              fields: [{ name: "attachment_ids", reason: "attachmentNotFound" }],
              trace_id: "tr-e2e",
            },
          },
        };
      const stored = message(
        "staff",
        STAFF.find((s) => s.id === me())?.name ?? "Staff",
        body.message.trim(),
        body.internal === true,
      );
      for (const file of files as Upload[]) {
        file.sent = true;
        file.internal = body.internal === true;
        stored.attachments.push({
          id: file.id,
          name: file.name,
          content_type: file.content_type,
          size_bytes: file.size_bytes,
        });
      }
      t.messages.push(stored);
      if (!body.internal) {
        t.state = body.awaits_client ? "to_complete" : "open";
        t.answer_due_at = null;
      }
      return { status: 201, body: stored };
    });
    if (state.loseMessage > 0) {
      state.loseMessage -= 1;
      return "abort";
    }
    return reply;
  }

  /** The rules of PATCH on the finding (R801), as the API applies them. */
  function findingProblem(t: Stored, body: components["schemas"]["TicketUpdate"]): Reply | null {
    const dated = (c?: string) => c === "damage" || c === "loss";
    const given = (["found_on", "found_time", "late_reason"] as const).filter((k) => body[k]);
    if (given.length && !dated(body.category))
      return error(400, "VALIDATION_FAILED", "notAllowed", given[0]);
    if (given.length && !body.found_on)
      return error(400, "VALIDATION_FAILED", "required", "found_on");
    if (body.category && body.category !== t.category && t.contact)
      return error(422, "RULE_REFUSED", "contactCategory", "category");
    // The same finding again is a retry, no change.
    if (body.found_on && t.found_on)
      return body.found_on === t.found_on && (body.found_time ?? null) === t.found_time
        ? null
        : error(422, "RULE_REFUSED", "alreadyStated", "found_on");
    if (body.category !== t.category && dated(body.category) && !t.found_on && !body.found_on)
      return error(400, "VALIDATION_FAILED", "required", "found_on");
    if (body.found_on && body.found_on < LATE_BEFORE && !body.late_reason)
      return error(422, "RULE_REFUSED", "reportedLate", "found_on");
    return null;
  }

  function change(t: Stored, call: Call): Reply {
    const body = call.body as components["schemas"]["TicketUpdate"];
    if (t.state === "archived") return error(409, "STATE_CONFLICT", "archived");
    if (!canAct(t)) return error(403, "ACCESS_DENIED");
    const refused = state.refuseChange ?? findingProblem(t, body);
    state.refuseChange = null;
    if (refused) return refused;
    if (body.found_on) {
      const late = body.found_on < LATE_BEFORE;
      t.found_on = body.found_on;
      t.found_time = body.found_time ?? null;
      t.late_reason = late ? body.late_reason! : null;
      t.report_due_at = iso(late ? -48 * HOUR : 26 * HOUR);
    }
    if (body.priority) t.priority = body.priority;
    if (body.category) t.category = body.category;
    if (body.assignee_id !== undefined)
      t.assignee = body.assignee_id ? staffRef(body.assignee_id) : null;
    if (body.state === "resolved") {
      t.state = "resolved";
      t.answer_due_at = null;
      t.reopenable_until = iso(30 * 24 * HOUR);
    }
    if (body.state === "open" && t.state === "resolved") {
      t.state = "open";
      t.reopenable_until = null;
    }
    if (state.loseChange) {
      state.loseChange = false;
      return "abort";
    }
    return { status: 200, body: view(t) };
  }

  function propose(call: Call): Reply {
    const body = call.body as components["schemas"]["CreditNoteCreate"];
    return keyed(call, () => {
      if (state.role !== "customer_service") return error(403, "ACCESS_DENIED");
      const t = find(body.ticket_ref!)!;
      if (state.refuseCredit) {
        const reason = state.refuseCredit;
        state.refuseCredit = null;
        return error(422, "RULE_REFUSED", reason);
      }
      const invoice = invoices(t).find((i) => i.id === body.invoice_id)!;
      const note: Note = {
        id: `note-${t.notes.length + 1}`,
        status: "proposed",
        number: null,
        invoice_id: invoice.id,
        invoice_number: invoice.number,
        total_millimes: body.total_millimes,
        proposed_at: iso(0),
      };
      t.notes.push(note);
      return { status: 201, body: { ...note, reason: body.reason } };
    });
  }

  function templates(call: Call, id: string | undefined): Reply {
    if (call.method === "GET") return { status: 200, body: state.templates };
    const body = call.body as Partial<Template>;
    const taken = state.templates.some(
      (t) => t.id !== id && t.title.toLowerCase() === body.title?.toLowerCase(),
    );
    if (taken) return error(422, "RULE_REFUSED", "titleTaken");
    if (call.method === "POST")
      return keyed(call, () => {
        const created = {
          body_ar: null,
          body_en: null,
          ...body,
          id: `tpl-${state.templates.length + 1}`,
          active: true,
        } as Template;
        state.templates.push(created);
        return { status: 201, body: created };
      });
    const found = state.templates.find((t) => t.id === id)!;
    Object.assign(found, body);
    return { status: 200, body: found };
  }

  function handler(call: Call): Reply | undefined {
    const { method, path } = call;
    if (path === "/v1/tickets/queue") return queue(new URLSearchParams(call.search));
    if (path === "/v1/tickets/assignees") return { status: 200, body: STAFF };
    if (path === "/v1/tickets" && method === "POST")
      return keyed(call, () => {
        const body = call.body as components["schemas"]["TicketInput"];
        if (body.order_code !== "FG-Q2PV-6XKB") return error(422, "RULE_REFUSED", "orderNotFound");
        const late = body.found_on !== undefined && body.found_on < LATE_BEFORE;
        if (late && !body.late_reason)
          return error(422, "RULE_REFUSED", "reportedLate", "found_on");
        const files = (body.attachment_ids ?? []).map((id) => state.uploads.get(id));
        if (files.some((f) => !f || f.sent))
          return error(422, "RULE_REFUSED", "attachmentNotFound", "attachment_ids");
        const first = message("staff", "Nadia B.", body.message);
        for (const file of files as Upload[]) {
          file.sent = true;
          const { id, name, content_type, size_bytes } = file;
          first.attachments.push({ id, name, content_type, size_bytes });
        }
        const created = ticket("T-2050", {
          category: body.category,
          ...(body.found_on
            ? { found_on: body.found_on, found_time: body.found_time ?? null }
            : {}),
          ...(late ? { report_due_at: iso(-48 * HOUR), late_reason: body.late_reason! } : {}),
          messages: [first],
        });
        state.tickets.push(created);
        return { status: 201, body: { ref: created.ref } };
      });
    if (path === "/v1/credit-notes" && method === "POST") return propose(call);
    const template = /^\/v1\/ticket-templates(?:\/([^/]+))?$/.exec(path);
    if (template) return templates(call, template[1]);
    const match = /^\/v1\/tickets\/([^/]+)(\/staff-view|\/messages|\/proofs)?$/.exec(path);
    if (!match) return undefined;
    const t = find(match[1]!);
    if (!t) return error(404, "NOT_FOUND");
    if (match[2] === "/staff-view") return { status: 200, body: view(t) };
    if (match[2] === "/messages") return addMessage(t, call);
    if (match[2] === "/proofs")
      return {
        status: 200,
        body: {
          items:
            t.ref === "T-2041"
              ? [
                  {
                    parcel_id: "p1",
                    captured_at: iso(-22 * HOUR),
                    code_verified: true,
                    images: [],
                  },
                  {
                    parcel_id: "p2",
                    captured_at: iso(-22 * HOUR),
                    code_verified: false,
                    images: [
                      { id: PHOTO, kind: "photo" },
                      { id: SIGNATURE, kind: "signature" },
                    ],
                  },
                ]
              : [],
        },
      };
    return change(t, call);
  }

  /** A stored file put on a message without going through the upload. */
  function stored(id: string, name: string, type: Attachment["content_type"], bytes: Buffer) {
    const file = { id, name, content_type: type, size_bytes: bytes.length };
    state.uploads.set(id, { ...file, sent: true, internal: false, bytes });
    return file;
  }

  /** The name, type and bytes of the one part, as far as the browser lets the request be read. */
  function part(request: Request) {
    const body = request.postDataBuffer() ?? Buffer.alloc(0);
    const head = body.indexOf("\r\n\r\n");
    const headers = body.subarray(0, head).toString();
    const boundary = body.subarray(0, body.indexOf("\r\n"));
    const end = body.indexOf(boundary, head) - 2;
    return {
      name: Buffer.from(/filename="([^"]*)"/.exec(headers)?.[1] ?? "").toString(),
      type: /Content-Type: (\S+)/i.exec(headers)?.[1] ?? "",
      bytes: body.subarray(head + 4, end),
    };
  }

  /** The two file routes: binary bodies, which `fakeApi` (JSON only) cannot answer. Call after `fakeApi`. */
  async function files(page: Page) {
    const json = (reply: Exclude<Reply, "abort">) => ({
      status: reply.status,
      contentType: "application/json",
      body: JSON.stringify(reply.body),
    });
    await page.route("**/v1/ticket-attachments", async (route) => {
      const key = route.request().headers()["idempotency-key"]!;
      const { name, type, bytes } = part(route.request());
      state.uploadRequests.push({ key, name, type });
      await state.holdUpload;
      if (state.refuseUpload) {
        const [status, reason] = state.refuseUpload;
        state.refuseUpload = null;
        return route.fulfill(json(error(status, "X", reason) as Exclude<Reply, "abort">));
      }
      let reply = state.replays.get(key) as Exclude<Reply, "abort"> | undefined;
      if (!reply) {
        const file = {
          id: `up-${state.uploads.size + 1}`,
          name,
          content_type: type as Attachment["content_type"],
          size_bytes: bytes.length,
        };
        state.uploads.set(file.id, { ...file, sent: false, internal: false, bytes });
        reply = { status: 201, body: file };
        state.replays.set(key, reply);
      }
      if (state.loseUpload > 0) {
        state.loseUpload -= 1;
        return route.abort("connectionfailed");
      }
      return route.fulfill(json(reply));
    });
    await page.route("**/v1/tickets/*/attachments/*", async (route) => {
      const [, ref, id] = /tickets\/([^/]+)\/attachments\/([^/?]+)/.exec(route.request().url())!;
      state.opened.push(`${ref}/${id}`);
      const contact = find(ref!)?.contact?.file;
      if (contact && contact.id === id) {
        if (contact.state === "unscanned" && state.scan === "down")
          return route.fulfill(json({ status: 503, body: {} }));
        if (contact.state === "unscanned")
          contact.state = state.scan === "infected" ? "infected" : "clean";
        if (contact.state === "infected")
          return route.fulfill(
            json(error(422, "RULE_REFUSED", "infected") as Exclude<Reply, "abort">),
          );
        return route.fulfill({ contentType: contact.content_type, body: "%PDF-1.4 contact" });
      }
      const file = state.uploads.get(id!);
      if (!file?.sent) return route.fulfill(json({ status: 404, body: {} }));
      return route.fulfill({ contentType: file.content_type, body: file.bytes });
    });
  }

  return { state, handler, find, customerView, stored, files };
}
