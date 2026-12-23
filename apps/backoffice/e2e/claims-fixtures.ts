import type { components } from "@fastgo/contract";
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

const HOUR = 3_600_000;
/**
 * The time of these tests, for the answers and for the page: noon in Tunis. On the real clock, an answer due in 25 minutes reads "Demain" from
 * 23:35 on, and the queue test failed every night.
 */
export const NOW = new Date("2026-12-22T11:00:00Z");
const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

const error = (status: number, code: string, reason?: string): Reply => ({
  status,
  body: {
    error: {
      code,
      message: "SERVER TEXT, never shown",
      fields: reason ? [{ name: "x", reason }] : [],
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
  attachments: [],
});

type Stored = Ticket & { notes: Note[] };

function ticket(ref: string, over: Partial<Stored> = {}): Stored {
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
        file: null,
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
    replays: new Map<string, Reply>(),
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
      .map((m) => ({ author: m.author, body: m.body }));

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
    const body = call.body as { message: string; internal?: boolean; awaits_client?: boolean };
    const reply = keyed(call, () => {
      if (t.state === "archived") return error(409, "STATE_CONFLICT", "archived");
      if (!canAct(t)) return error(403, "ACCESS_DENIED");
      if (!body.internal && t.contact) return error(422, "RULE_REFUSED", "noClientChannel");
      if (!body.internal && t.state === "resolved") return error(409, "STATE_CONFLICT", "resolved");
      const stored = message(
        "staff",
        STAFF.find((s) => s.id === me())?.name ?? "Staff",
        body.message.trim(),
        body.internal === true,
      );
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

  function change(t: Stored, call: Call): Reply {
    const body = call.body as components["schemas"]["TicketUpdate"];
    if (t.state === "archived") return error(409, "STATE_CONFLICT", "archived");
    if (!canAct(t)) return error(403, "ACCESS_DENIED");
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
        const body = call.body as { order_code: string; category: string; message: string };
        if (body.order_code !== "FG-Q2PV-6XKB") return error(422, "RULE_REFUSED", "orderNotFound");
        const created = ticket("T-2050", {
          category: body.category,
          messages: [message("staff", "Nadia B.", body.message)],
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

  return { state, handler, find, customerView };
}
