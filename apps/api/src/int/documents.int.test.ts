/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import addFormatsModule from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  addableKinds,
  APPLICATION_PAPER_READERS,
  canRemove,
  DOCUMENT_UPLOAD_KINDS,
  DOCUMENTS,
  type DocumentKind,
  type DocumentRole,
  type DocumentUploadKind,
} from "@fastgo/domain";
import { loseCommitAnswer } from "./flaky-store.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { fileOf, multipartForm } from "../contact/multipart-form.ts";
import { Db } from "../db/index.ts";
import { documentsOptions } from "../documents/wiring.ts";
import { driverOptions } from "../driver/wiring.ts";
import { driverApplicationsOptions } from "../driver-applications/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { SAMPLES } from "../files/samples.ts";
import { EICAR, FakeScanner } from "../files/scan.ts";
import { fleetOptions } from "../fleet/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { runProofFileErasure } from "../orders/proof-erasure.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account, individual, seedMission, seedOrder } from "./cash-seed.ts";
import { seedMerchants, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GES-02 (DR31, screen A28): the documents library over HTTP, on a real database, with an in-memory object store and a fake scanner.
// Fake names and phones.

const ORIGIN = "https://gofast.example";
const MB5 = 5 * 1024 * 1024;
const SIGNED_IN = [
  "individual",
  "merchant",
  "driver",
  "agent",
  "operations",
  "logistics",
  "customer_service",
  "accountant",
  "management",
  "admin",
  "cashier",
  "hr",
] as const;
type Role = (typeof SIGNED_IN)[number];
/** The x-roles of the reads, and of the writes (contract). */
const READ_ROUTE: readonly string[] = [
  "management",
  "operations",
  "agent",
  "logistics",
  "customer_service",
  "accountant",
  "admin",
  "hr",
];
const WRITE_ROUTE: readonly string[] = [
  "agent",
  "logistics",
  "customer_service",
  "accountant",
  "admin",
  "hr",
];

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let workerDb: Db;
let app: NestFastifyApplication;
const files = new MemoryFileStore();
const scanner = new FakeScanner();

type Json = Record<string, any>;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0] as Json;
const count = async (from: string, values: unknown[] = []) =>
  (await one(`select count(*)::int as n from ${from}`, values)).n as number;

type Res = {
  statusCode: number;
  json: () => any;
  rawPayload: Buffer;
  headers: Record<string, any>;
};
type Who = { id: string; role: Role; cookie: string };
const headers = (who?: Who) => ({
  origin: ORIGIN,
  ...(who ? { cookie: `session=${who.cookie}` } : {}),
});
let ipSeq = 0;
const freshIp = () => `10.31.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;
const call = (method: "GET" | "DELETE", url: string, who?: Who) =>
  app.inject({
    method,
    url,
    remoteAddress: freshIp(),
    headers: headers(who),
  }) as unknown as Promise<Res>;
const errorOf = (r: Res) => [r.statusCode, r.json().error?.code, r.json().error?.fields];
const field = (name: string, reason: string) => [{ name, reason }];

type Part = { bytes: Buffer; filename?: string };
const pdf = (filename = "piece.pdf", size = 3_000): Part => ({
  bytes: fileOf(SAMPLES["application/pdf"], size),
  filename,
});
const upload = (
  who: Who | undefined,
  fields: Record<string, string>,
  parts: Part[] = [pdf()],
  key: string = randomUUID(),
) => {
  const form = multipartForm(
    fields,
    parts.map((p) => ({
      filename: p.filename ?? "piece",
      type: "application/octet-stream",
      bytes: p.bytes,
    })),
  );
  return app.inject({
    method: "POST",
    url: "/v1/documents",
    remoteAddress: freshIp(),
    payload: form.payload,
    headers: { ...headers(who), ...form.headers, "idempotency-key": key },
  }) as unknown as Promise<Res>;
};

const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
(addFormatsModule as unknown as (a: Ajv2020) => void)(ajv);
const matches = (path: string, method: string, res: Res) => {
  const { schema } = spec.paths[path][method].responses[res.statusCode].content["application/json"];
  const validate = ajv.compile({ ...schema, components: spec.components });
  expect(validate(res.json()) ? true : JSON.stringify(validate.errors)).toBe(true);
};

async function signIn(id: string, role: Role): Promise<Who> {
  const { v } = await one(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [id],
  );
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await one(
              "insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id",
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).id as string,
          bearer: false,
        }
      : undefined;
  const customer = role === "individual" || role === "merchant";
  const cookie = await new SessionStore(redis).create(id, !customer, v as string, driver);
  return { id, role, cookie };
}
async function person(role: Role, name?: string): Promise<Who> {
  const id = await account(testDb, role);
  if (name) await q("update core.accounts set full_name = $2 where id = $1", [id, name]);
  // a merchant is signed in as a member of a company
  if (role === "merchant")
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [await company("Societe Du Commercant"), id],
    );
  return signIn(id, role);
}

// ---- the seeds ------------------------------------------------------------------------------------------------------------------------

let merchants: Awaited<ReturnType<typeof seedMerchants>>;
let seq = 0;

async function company(name: string, status = "active"): Promise<string> {
  return (
    await one("insert into core.companies (legal_name, status) values ($1, $2) returning id", [
      name,
      status,
    ])
  ).id as string;
}

async function orderOf() {
  const owner = await individual(testDb);
  const order = await seedOrder(testDb, merchants, owner, { segment: "b2c" });
  return { ...order, owner: owner.owner };
}

/** Superuser, replica role: the invoice triggers and guards are tested in their own files. */
async function replica<T>(run: () => Promise<T>): Promise<T> {
  await q("begin");
  try {
    await q("set local session_replication_role = replica");
    const out = await run();
    await q("commit");
    return out;
  } catch (error) {
    await q("rollback");
    throw error;
  }
}

async function invoice(
  o: { buyer?: string; companyId?: string; customerId?: string; at?: string } = {},
): Promise<{ id: string; number: string; customerId: string }> {
  seq += 1;
  const number = `FAC-2026-${String(seq).padStart(7, "0")}`;
  const customerId = o.customerId ?? merchants.userA;
  const { id } = await replica(() =>
    one(
      `insert into gestion.invoices (number, customer_id, company_id, issued_at, net_millimes, total_millimes, due_millimes, buyer_name,
          period, due_on)
       values ($1, $2, $3, coalesce($4::timestamptz, now()), 1000, 1000, 1000, $5, '2040-01', '2040-02-01') returning id`,
      [number, customerId, o.companyId ?? null, o.at ?? null, o.buyer ?? "Acheteur Fictif"],
    ),
  );
  return { id: id as string, number, customerId };
}

async function creditNote(
  invoiceId: string,
  status: "proposed" | "approved" | "issued" = "issued",
  at?: string,
): Promise<{ id: string; number: string }> {
  seq += 1;
  const number = `AV-2026-${String(seq).padStart(7, "0")}`;
  const [a, b, c] = [
    await account(testDb, "customer_service"),
    await account(testDb, "accountant"),
    await account(testDb, "admin"),
  ];
  const { id } = await replica(() =>
    one(
      `insert into gestion.credit_notes (invoice_id, total_millimes, reason, status, proposed_by, proposed_at,
          approved_by, approved_at, issued_by, issued_at, number)
       values ($1, 100, 'motif', $2, $3, now(),
          case when $2 <> 'proposed' then $4::uuid end, case when $2 <> 'proposed' then now() end,
          case when $2 = 'issued' then $5::uuid end, case when $2 = 'issued' then coalesce($6::timestamptz, now()) end,
          case when $2 = 'issued' then $7 end) returning id`,
      [invoiceId, status, a, b, c, at ?? null, number],
    ),
  );
  return { id: id as string, number };
}

async function storedFile(prefix: string, type: string, bytes: Buffer, at?: string) {
  const key = `${prefix}/${randomUUID()}`;
  await files.put(key, bytes, type);
  const { id } = await one(
    `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at, created_at)
     values ($1, $2, $3, repeat('a', 64), now(), coalesce($4::timestamptz, now())) returning id`,
    [key, type, bytes.length, at ?? null],
  );
  return { id: id as string, key };
}

/** One proof image of the order's first parcel; `kinds` are the proofs that share it. */
async function proofImage(
  order: { id: string; parcels: string[] },
  o: {
    kinds?: ("photo" | "signature")[];
    type?: string;
    at?: string;
    verdict?: "verified" | "rejected";
  } = {},
): Promise<string> {
  const driver = await account(testDb, "driver");
  const mission = await seedMission(testDb, order.id, driver);
  const type = o.type ?? "image/jpeg";
  const file = await storedFile("photo", type, SAMPLES[type as "image/jpeg"], o.at);
  const { id } = await one(
    `insert into core.mission_photos (mission_id, file_id, driver_id, created_at)
     values ($1, $2, $3, coalesce($4::timestamptz, now())) returning id`,
    [mission, file.id, driver, o.at ?? null],
  );
  for (const kind of o.kinds ?? ["photo"]) {
    const proof = await one(
      "insert into core.proofs (parcel_id, kind, file_id) values ($1, $2, $3) returning id",
      [order.parcels[0], kind, file.id],
    );
    const verdict = o.verdict ?? "verified";
    await q(
      `insert into core.proof_attempts (parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
          offline_failed_attempts, verdict, reason, proof_id)
       values ($1, $2, $3, gen_random_uuid(), now(), now(), false, 0, $4, $5, $6)`,
      [
        order.parcels[0],
        mission,
        driver,
        verdict,
        verdict === "rejected" ? "stateChanged" : null,
        proof.id,
      ],
    );
  }
  return id as string;
}

type Application = { id: string; driver: string; reference: string; files: Record<string, string> };
async function application(
  o: { status?: "accepted" | "received"; name?: string; kinds?: string[] } = {},
): Promise<Application> {
  seq += 1;
  const reference = `CL-${9000 + seq}`;
  const accepted = (o.status ?? "accepted") === "accepted";
  const name = o.name ?? `Livreur Candidat ${seq}`;
  const driver = accepted ? await account(testDb, "driver") : "";
  if (accepted) await q("update core.accounts set full_name = $2 where id = $1", [driver, name]);
  const decider = await account(testDb, "logistics");
  const { id } = await one(
    `insert into core.driver_applications (reference, status, token_hash, started_at, full_name, phone_e164, vehicle_kind, submitted_at,
        decided_at, decided_by, driver_id)
     values ($1, $2, $3, now(), $4, '+21620000123', 'moto', now(), case when $5 then now() end, case when $5 then $6::uuid end,
        case when $5 then $7::uuid end) returning id`,
    [
      reference,
      o.status ?? "accepted",
      randomUUID().replace(/-/g, "").repeat(2),
      name,
      accepted,
      decider,
      driver || null,
    ],
  );
  // the vehicle an acceptance creates (0142): the vehicle papers of the application are linked to it
  if (accepted)
    await q(
      "insert into core.vehicles (kind, driver_id, application_id, created_at) values ('moto', $1, $2, now())",
      [driver, id],
    );
  const byKind: Record<string, string> = {};
  for (const kind of o.kinds ?? ["cin", "registration"]) {
    const file = await storedFile("driverapp", "application/pdf", pdf().bytes);
    await q(
      "insert into core.driver_application_files (application_id, kind, file_id, created_at) values ($1, $2, $3, now())",
      [id, kind, file.id],
    );
    byKind[kind] = file.id;
  }
  return { id: id as string, driver, reference, files: byKind };
}

async function vehicleOf(driver: string, plate: string, name: string): Promise<string> {
  const row = await one(
    "insert into core.vehicles (name, kind, plate, driver_id, created_at) values ($1, 'moto', $2, $3, now()) returning id",
    [name, plate, driver],
  );
  return row.id as string;
}

/** A claim with one message that holds one file, inserted by the owner. `internal`: an internal note's file. */
async function claimFile(
  orderId: string,
  author: string,
  o: { internal?: boolean; name?: string; category?: string; at?: string } = {},
): Promise<{ id: string; ref: string; ticket: string }> {
  const ticket = await one(
    "insert into core.tickets (order_id, opened_by, category) values ($1, $2, $3) returning id, ref",
    // a contact request has no order and no author
    o.category === "contact" ? [null, null, "contact"] : [orderId, author, o.category ?? "damage"],
  );
  const message = await one(
    `insert into core.ticket_messages (ticket_id, author_id, body, is_internal, author_kind, created_at)
     values ($1, $2, 'texte', $3, 'staff', now()) returning id`,
    [ticket.id, author, o.internal ?? false],
  );
  const id = await ticketFile(ticket.id as string, message.id as string, 1, o);
  return { id, ref: ticket.ref as string, ticket: ticket.id as string };
}

async function ticketFile(
  ticket: string,
  message: string | null,
  position: number | null,
  o: { name?: string; at?: string } = {},
): Promise<string> {
  const file = await storedFile("claim", "application/pdf", pdf().bytes, o.at);
  await q("update core.files set file_name = $2 where id = $1", [file.id, o.name ?? "constat.pdf"]);
  await q(
    "insert into core.ticket_files (ticket_id, file_id, message_id, position) values ($1, $2, $3, $4)",
    [ticket, file.id, message, position],
  );
  return file.id;
}

/** A payment of the invoice with its proof. Returns the payment's id: the document's. */
async function paymentProof(invoiceId: string, at?: string, canceled = false): Promise<string> {
  const by = await account(testDb, "accountant");
  const payment = await replica(() =>
    one(
      `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at,
          canceled_at, canceled_by, cancel_reason)
       values ($1, 100, 'transfer', 'R-FAKE', '2030-01-01', 'manual', $2, now(), case when $3 then now() end,
          case when $3 then $2::uuid end, case when $3 then 'erreur' end) returning id`,
      [invoiceId, by, canceled],
    ),
  );
  const key = `payment-proofs/${randomUUID()}`;
  const bytes = fileOf(SAMPLES["application/pdf"], 2_000);
  await files.put(key, bytes, "application/pdf");
  await q(
    `insert into gestion.payment_proofs (payment_id, file_key, content_type, size_bytes, uploaded_at, uploaded_by)
     values ($1, $2, 'application/pdf', $3, coalesce($4::timestamptz, now()), $5)`,
    [payment.id, key, bytes.length, at ?? null, by],
  );
  return payment.id as string;
}

let weeks = 0;
/** A prepared COD payout of the company, one Tuesday each. */
async function codPayout(companyId: string, at?: string): Promise<{ id: string; day: string }> {
  const by = await account(testDb, "accountant");
  const row = await one(
    `insert into gestion.cod_payouts (company_id, payout_on, period_from, period_to, status, collected_millimes, fees_millimes,
        deducted_millimes, net_millimes, prepared_by, prepared_at)
     values ($1, date '2025-01-07' + 7 * $3::int, date '2024-12-31' + 7 * $3::int, date '2025-01-06' + 7 * $3::int, 'prepared', 1000,
        0, 0, 1000, $2, coalesce($4::timestamptz, now())) returning id, payout_on::text as day`,
    [companyId, by, weeks++, at ?? null],
  );
  return { id: row.id as string, day: row.day as string };
}

async function purchase(supplier: string, reference: string | null, boughtOn = "2030-01-02") {
  return (
    await one(
      `insert into gestion.supplier_purchases (supplier, reference, bought_on, amount_millimes, created_by, created_at)
       values ($1, $2, $3, 1000, $4, now()) returning id`,
      [supplier, reference, boughtOn, people.accountant.id],
    )
  ).id as string;
}

/** What each kind of upload is linked to in the world. */
type Targets = Record<DocumentUploadKind, string>;
type Doc = { source: string; id: string; kind: DocumentKind; paper?: boolean };
let targets: Targets;
let world: Doc[];
let admin: Who;
const people = {} as Record<Role, Who>;

/** Who reads one document of the world, by the table of the contract. */
const reads = (role: string, doc: Doc): boolean =>
  (doc.paper ? APPLICATION_PAPER_READERS : DOCUMENTS[doc.kind].readers).includes(
    role as DocumentRole,
  );

const added = async (who: Who, kind: DocumentUploadKind, link?: string, extra: object = {}) => {
  const r = await upload(who, { kind, link_id: link ?? targets[kind], ...extra });
  expect(r.statusCode, r.rawPayload.toString()).toBe(201);
  return r.json() as Json;
};
/** Who seeds a kind: hr for the papers of an HR file (DR36, admin has no right on them), else the admin. */
const adderOf = (kind: DocumentKind): Who =>
  // the proof of a payment is the accountant's alone (DR26)
  kind === "staff_document" ? people.hr : kind === "payment_proof" ? people.accountant : admin;
const list = async (who: Who, query = ""): Promise<Json[]> => {
  const r = await call("GET", `/v1/documents?limit=100${query}`, who);
  expect(r.statusCode, r.rawPayload.toString()).toBe(200);
  matches("/v1/documents", "get", r);
  return r.json().items as Json[];
};
const fileUrl = (doc: { source: string; id: string }) =>
  `/v1/documents/${doc.source}/${doc.id}/file`;
const auditOf = async (action: string, entityId: string) =>
  (
    await q(
      "select actor_id, actor_role, entity, details from gestion.audit_events where action = $1 and entity_id = $2 order by id",
      [action, entityId],
    )
  ).rows as Json[];

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  merchants = await seedMerchants(testDb);
  const deps = { db, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 7) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    invoicesOptions({ db }),
    // the own routes of the three sources the library only reads
    claimsOptions({ db, redis, attachments: { files, scanner } }),
    paymentsOptions({ db, proofs: { files, scanner } }),
    merchantsOptions({ db, redis }),
    fleetOptions({ db }),
    driverOptions({ ...deps, photos: { files, scanner } }),
    driverApplicationsOptions({ ...deps, altchaHmacKey: "h".repeat(40), files, scanner }),
    documentsOptions({ db, files, scanner }),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(db),
    },
  );
  for (const role of SIGNED_IN) people[role] = await person(role);
  admin = people.admin;

  const order = await orderOf();
  const merchantCompany = await company("Societe Bibliotheque");
  const driver = await account(testDb, "driver");
  await q("update core.accounts set full_name = 'Sami Livreur' where id = $1", [driver]);
  const vehicle = await vehicleOf(driver, "111 TU 2222", "Moto Sym");
  // GES-06: an HR file; hr alone adds its papers
  const file = (
    await one(
      "insert into gestion.staff_files (full_name, status, hired_on, created_at) values ('Nadia Dossier', 'employee', '2029-01-01', now()) returning id",
    )
  ).id as string;
  targets = {
    staff_document: file,
    order_document: order.id,
    customer_document: merchantCompany,
    contract: merchantCompany,
    driver_document: driver,
    vehicle_document: vehicle,
    // GES-10: a supplier purchase, its invoice
    purchase_document: await purchase("Fournisseur Fictif", "FF-1"),
    // GES-07: a fleet expense, its receipt
    expense_receipt: (
      await one(
        `insert into gestion.fleet_expenses (category, amount_millimes, spent_on, payment_method, created_by, created_at)
         values ('other', 1000, '2030-01-01', 'cash', $1, now()) returning id`,
        [people.admin.id],
      )
    ).id as string,
  };
  const bill = await invoice({ companyId: merchantCompany });
  const note = await creditNote(bill.id);
  const image = await proofImage(order);
  const papers = await application();
  world = [
    { source: "invoice", id: bill.id, kind: "invoice" },
    { source: "credit_note", id: note.id, kind: "credit_note" },
    { source: "proof", id: image, kind: "delivery_proof" },
    { source: "driver_application", id: papers.files.cin!, kind: "driver_document", paper: true },
    {
      source: "driver_application",
      id: papers.files.registration!,
      kind: "vehicle_document",
      paper: true,
    },
    {
      source: "claim_file",
      id: (await claimFile(order.id, people.admin.id)).id,
      kind: "claim_file",
    },
    { source: "payment_proof", id: await paymentProof(bill.id), kind: "payment_proof" },
    {
      source: "cod_statement",
      id: (await codPayout(merchantCompany)).id,
      kind: "cod_statement",
    },
  ];
  for (const kind of DOCUMENT_UPLOAD_KINDS)
    world.push({ source: "upload", id: (await added(adderOf(kind), kind)).id, kind });
}, 240_000);
afterAll(async () => {
  await app?.close();
  redis?.disconnect();
  await db?.close().catch(() => undefined);
  await workerDb?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});
beforeEach(() => {
  files.down = false;
  scanner.down = false;
});

// ---- rights ---------------------------------------------------------------------------------------------------------------------------

describe("R202 GH-438: an upload whose COMMIT answer is lost", () => {
  it("keeps the file of the row it wrote: the retry is told to look at the list, and the document there opens", async () => {
    const rows = async () =>
      (await testDb.superClient.query("select id from core.documents")).rows.map((r) => r.id);
    const before = await rows();
    const objects = files.objects.size;
    loseCommitAnswer("core.create_document", 1);
    const kind = "vehicle_document";
    try {
      const r = await upload(adderOf(kind), { kind, link_id: targets[kind] });
      expect(r.statusCode).toBe(500);
    } finally {
      vi.restoreAllMocks();
    }
    const id = (await rows()).find((x) => !before.includes(x))!;
    expect(id).toBeDefined();
    expect(files.objects.size).toBe(objects + 1);
    const doc = (await list(adderOf(kind))).find((d) => d.id === id) as {
      source: string;
      id: string;
    };
    const opened = await call("GET", fileUrl(doc), adderOf(kind));
    expect(opened.statusCode).toBe(200);
    await testDb.superClient.query("delete from core.documents where id = $1", [id]);
  });
});

describe("DR31 GES-02: who reads, opens, adds and removes each kind", () => {
  it("DR31: the list holds exactly what the role reads, for every role; the others are refused", async () => {
    expect(errorOf(await call("GET", "/v1/documents"))).toEqual([401, "AUTH_REQUIRED", []]);
    for (const role of SIGNED_IN) {
      if (!READ_ROUTE.includes(role)) {
        expect((await call("GET", "/v1/documents", people[role])).statusCode, role).toBe(403);
        continue;
      }
      const items = await list(people[role]);
      expect(items.map((i) => i.id).sort(), role).toEqual(
        world
          .filter((d) => reads(role, d))
          .map((d) => d.id)
          .sort(),
      );
      for (const i of items) {
        const doc = world.find((d) => d.id === i.id)!;
        expect([i.source, i.kind], role).toEqual([doc.source, doc.kind]);
        expect(i.can_remove, `${role} ${i.kind}`).toBe(
          // the uploads of the world were added by the admin
          doc.source === "upload" && canRemove(role as DocumentRole, i.kind, role === "admin"),
        );
      }
    }
  }, 60_000);

  it("DR31: every role opens exactly what it lists, and every opening is in the audit log", async () => {
    for (const doc of world) {
      expect((await call("GET", fileUrl(doc))).statusCode, doc.kind).toBe(401);
      for (const role of SIGNED_IN) {
        const r = await call("GET", fileUrl(doc), people[role]);
        const want = !READ_ROUTE.includes(role) ? 403 : reads(role, doc) ? 200 : 404;
        expect(r.statusCode, `${role} ${doc.source} ${doc.kind}`).toBe(want);
        if (want !== 200) continue;
        expect(r.headers["cache-control"]).toBe("private, no-store");
        expect(r.headers["x-content-type-options"]).toBe("nosniff");
        expect(r.headers["content-disposition"]).toContain("attachment");
      }
      const opened = READ_ROUTE.filter((role) => reads(role, doc));
      const own = await auditOf("document.read", doc.id);
      if (doc.paper) {
        // A paper of an application keeps its own entry only.
        expect(own).toEqual([]);
        continue;
      }
      expect(own.map((a) => a.actor_role).sort(), doc.kind).toEqual([...opened].sort());
      for (const a of own) {
        expect(a.entity).toBe("document");
        expect(a.details).toEqual({ source: doc.source, kind: doc.kind });
      }
    }
    expect(
      await count("gestion.audit_events where action = 'driverApplication.documentRead'"),
    ).toBe(2 * APPLICATION_PAPER_READERS.length);
  }, 120_000);

  it("DR31: the name and the bytes are those of the source", async () => {
    const items = await list(admin);
    const staffDocs = await list(people.hr, `&kind=staff_document`);
    const proofs = await list(people.accountant, `&kind=payment_proof`);
    for (const doc of world) {
      const who = adderOf(doc.kind);
      const item = [...items, ...staffDocs, ...proofs].find((i) => i.id === doc.id)!;
      const r = await call("GET", fileUrl(doc), who);
      expect(r.headers["content-type"], doc.kind).toBe(item.content_type);
      expect(r.headers["content-disposition"], doc.kind).toContain(`filename="${item.name}"`);
      expect(r.rawPayload.length, doc.kind).toBeGreaterThan(0);
    }
    const byKind = (source: string, kind: string) =>
      items.find((i) => i.source === source && i.kind === kind)!;
    expect(byKind("invoice", "invoice").name).toMatch(/^FAC-2026-\d{7}\.pdf$/);
    expect(byKind("credit_note", "credit_note").name).toMatch(/^AV-2026-\d{7}\.pdf$/);
    expect(byKind("proof", "delivery_proof").name).toMatch(/^FG-K\d{3}-0000-photo\.jpg$/);
    expect(byKind("driver_application", "driver_document").name).toMatch(/^CL-\d{4}-cin\.pdf$/);
    expect(byKind("upload", "contract").name).toBe("piece.pdf");
    expect([
      byKind("invoice", "invoice").keep_months,
      byKind("credit_note", "credit_note").keep_months,
      byKind("proof", "delivery_proof").keep_months,
      byKind("driver_application", "driver_document").keep_months,
      byKind("upload", "contract").keep_months,
    ]).toEqual([120, 120, 12, null, null]);
    expect(byKind("invoice", "invoice").link).toEqual({
      type: "customer",
      id: targets.contract,
      label: "Acheteur Fictif",
    });
    expect(byKind("upload", "contract").link).toEqual({
      type: "customer",
      id: targets.contract,
      label: "Societe Bibliotheque",
    });
    expect(staffDocs.find((i) => i.link.id === targets.staff_document)!.link).toEqual({
      type: "staff",
      id: targets.staff_document,
      label: "Nadia Dossier",
    });
    expect(byKind("upload", "driver_document").link).toEqual({
      type: "driver",
      id: targets.driver_document,
      label: "Sami Livreur",
    });
    expect(byKind("upload", "vehicle_document").link).toEqual({
      type: "vehicle",
      id: targets.vehicle_document,
      label: "111 TU 2222 · Moto Sym · Sami Livreur",
    });
    expect(byKind("driver_application", "vehicle_document").link.type).toBe("vehicle");
    expect(byKind("upload", "order_document").link).toMatchObject({
      type: "order",
      id: targets.order_document,
    });
    expect(byKind("upload", "order_document").link.label).toMatch(/^FG-K/);
  });

  it("DR31: every role adds exactly its kinds", async () => {
    for (const kind of DOCUMENT_UPLOAD_KINDS) {
      const fields = { kind, link_id: targets[kind] };
      expect((await upload(undefined, fields)).statusCode).toBe(401);
      for (const role of SIGNED_IN) {
        const before = await count("core.documents");
        const r = await upload(people[role], fields);
        const may = WRITE_ROUTE.includes(role) && addableKinds(role as DocumentRole).includes(kind);
        expect(r.statusCode, `${role} ${kind}`).toBe(may ? 201 : 403);
        if (may) {
          matches("/v1/documents", "post", r);
          expect(r.json()).toMatchObject({
            source: "upload",
            kind,
            can_remove: true,
            content_type: "application/pdf",
          });
        }
        expect(await count("core.documents")).toBe(before + (may ? 1 : 0));
      }
    }
  }, 60_000);

  it("DR31: every role removes exactly what it may, another's upload and its own", async () => {
    const other = await person("admin");
    const otherHr = await person("hr");
    for (const kind of DOCUMENT_UPLOAD_KINDS) {
      for (const role of SIGNED_IN) {
        const theirs = (await added(kind === "staff_document" ? otherHr : other, kind))
          .id as string;
        const r = await call("DELETE", `/v1/documents/${theirs}`, people[role]);
        const want = !WRITE_ROUTE.includes(role)
          ? 403
          : !DOCUMENTS[kind].readers.includes(role as DocumentRole)
            ? 404
            : canRemove(role as DocumentRole, kind, false)
              ? 204
              : 403;
        expect(r.statusCode, `${role} ${kind}`).toBe(want);
        expect(
          await count("core.documents where id = $1 and removed_at is not null", [theirs]),
        ).toBe(want === 204 ? 1 : 0);
      }
      for (const role of DOCUMENTS[kind].adders) {
        const mine = (await added(people[role as Role], kind)).id as string;
        expect(
          (await list(people[role as Role])).find((i) => i.id === mine)!.can_remove,
          `${role} ${kind}`,
        ).toBe(true);
        expect(
          (await call("DELETE", `/v1/documents/${mine}`, people[role as Role])).statusCode,
        ).toBe(204);
      }
    }
    expect((await call("DELETE", `/v1/documents/${randomUUID()}`)).statusCode).toBe(401);
  }, 120_000);

  it("DR31: a removed document leaves the list, cannot be opened, keeps its file, and is in the audit log once however often it is sent", async () => {
    const doc = (await added(people.hr, "driver_document")) as { id: string; source: string };
    const row = await one(
      "select f.storage_key as key from core.documents d join core.files f on f.id = d.file_id where d.id = $1",
      [doc.id],
    );
    expect((await call("DELETE", `/v1/documents/${doc.id}`, people.hr)).statusCode).toBe(204);
    expect((await list(admin)).map((i) => i.id)).not.toContain(doc.id);
    expect((await call("GET", fileUrl(doc), admin)).statusCode).toBe(404);
    for (const who of [people.hr, admin])
      expect((await call("DELETE", `/v1/documents/${doc.id}`, who)).statusCode).toBe(204);
    expect((await call("DELETE", `/v1/documents/${doc.id}`, people.logistics)).statusCode).toBe(
      403,
    );
    expect((await call("DELETE", `/v1/documents/${doc.id}`, people.accountant)).statusCode).toBe(
      404,
    );
    expect(files.objects.has(row.key)).toBe(true);
    expect(await auditOf("document.removed", doc.id)).toEqual([
      {
        actor_id: people.hr.id,
        actor_role: "hr",
        entity: "document",
        details: { kind: "driver_document" },
      },
    ]);
  });

  it("DR31: removals sent at the same time all answer 204 and write one audit entry", async () => {
    const doc = await added(people.hr, "driver_document");
    const sent = await Promise.all(
      [people.hr, admin, people.hr, admin].map((who) =>
        call("DELETE", `/v1/documents/${doc.id}`, who),
      ),
    );
    expect(sent.map((r) => r.statusCode)).toEqual([204, 204, 204, 204]);
    expect(await auditOf("document.removed", doc.id as string)).toHaveLength(1);
  });

  it("DR31: only uploads are removed: the id of another source is 404", async () => {
    for (const doc of world.filter((d) => d.source !== "upload"))
      expect((await call("DELETE", `/v1/documents/${doc.id}`, admin)).statusCode, doc.kind).toBe(
        404,
      );
  });

  it("DR31 DR19: hr reads the uploads of a driver, never the papers of an application", async () => {
    const items = await list(people.hr);
    expect(new Set(items.map((i) => i.source))).toEqual(new Set(["upload"]));
    expect(new Set(items.map((i) => i.kind))).toEqual(
      new Set(["driver_document", "staff_document"]),
    );
  });

  it("DR31: the database decides by the stored role, and the app login has no right on the table", async () => {
    const customer = people.individual;
    const rows = await db.withActor(
      { userId: customer.id, accountId: customer.id, role: "admin" },
      async (tx) => {
        const none = [
          sql`null::text[]`,
          sql`null::text`,
          sql`null::text[]`,
          sql`null::text`,
          sql`null::uuid`,
          sql`null::timestamptz`,
          sql`null::uuid`,
          sql`100`,
        ];
        const args = sql.join(none, sql`, `);
        return [
          (await tx.execute(sql`select * from core.document_uploads(${args})`)).rows.length,
          (await tx.execute(sql`select * from core.document_proofs(${args})`)).rows.length,
          (await tx.execute(sql`select * from core.document_papers(${args})`)).rows.length,
          (await tx.execute(sql`select * from core.document_claim_files(${args})`)).rows.length,
        ];
      },
    );
    expect(rows).toEqual([0, 0, 0, 0]);
    await expect(
      db.withActor({ userId: admin.id, accountId: admin.id, role: "admin" }, (tx) =>
        tx.execute(sql`select 1 from core.documents`),
      ),
    ).rejects.toThrow();
  });
});

// ---- the list -------------------------------------------------------------------------------------------------------------------------

describe("DR31 GES-02: the list", () => {
  it("DR31: a proposed or approved credit note, a failure photo and an application not accepted are not documents", async () => {
    const bill = await invoice({});
    const proposed = await creditNote(bill.id, "proposed");
    const approved = await creditNote(bill.id, "approved");
    const order = await orderOf();
    const driver = await account(testDb, "driver");
    const mission = await seedMission(testDb, order.id, driver);
    const file = await storedFile("photo", "image/jpeg", SAMPLES["image/jpeg"]);
    const failure = (
      await one(
        "insert into core.mission_photos (mission_id, file_id, driver_id) values ($1, $2, $3) returning id",
        [mission, file.id, driver],
      )
    ).id as string;
    const received = await application({ status: "received" });
    const ids = (await list(admin)).map((i) => i.id);
    for (const id of [proposed.id, approved.id, failure, received.files.cin!])
      expect(ids).not.toContain(id);
    for (const [source, id] of [
      ["credit_note", proposed.id],
      ["credit_note", approved.id],
      ["proof", failure],
      ["driver_application", received.files.cin!],
      // the right id under the wrong source
      ["upload", bill.id],
      ["invoice", failure],
    ])
      expect(
        (await call("GET", fileUrl({ source: source!, id: id! }), admin)).statusCode,
        source,
      ).toBe(404);
    expect((await call("GET", fileUrl({ source: "nothing", id: bill.id }), admin)).statusCode).toBe(
      400,
    );
  });

  it("DR31: an image shared by several proofs appears once; an erased or unscanned one not at all", async () => {
    const order = await orderOf();
    const shared = await proofImage(order, { kinds: ["signature", "photo", "photo"] });
    const signature = await proofImage(order, { kinds: ["signature"], type: "image/png" });
    const unscanned = await proofImage(order);
    await q(
      "update core.files set scanned_at = null where id = (select file_id from core.mission_photos where id = $1)",
      [unscanned],
    );
    const items = await list(admin, `&link_type=order&link_id=${order.id}`);
    expect(items.map((i) => i.id).sort()).toEqual([shared, signature].sort());
    expect(items.find((i) => i.id === shared)!.name).toBe(`${order.tracking}-photo.jpg`);
    expect(items.find((i) => i.id === signature)!.name).toBe(`${order.tracking}-signature.png`);
  });

  it("DR31: the signature sent with an accepted photo is listed with it, though only the photo has the verdict (0050)", async () => {
    const order = await orderOf();
    const photo = await proofImage(order);
    const signature = await proofImage(order, { kinds: ["signature"], type: "image/png" });
    const other = await proofImage(order, { kinds: ["signature"] });
    const proofOf =
      "select id from core.proofs where file_id = (select file_id::text from core.mission_photos where id = $1)";
    for (const image of [signature, other])
      await q(`delete from core.proof_attempts where proof_id in (${proofOf})`, [image]);
    await q(
      `update core.proofs set created_at = (select created_at from core.proofs where id in (${proofOf})) where id in (${proofOf.replace("$1", "$2")})`,
      [photo, signature],
    );
    // `other` was sent at another time: no accepted proof is its own
    await q(
      `update core.proofs set created_at = created_at - interval '1 hour' where id in (${proofOf})`,
      [other],
    );
    const ids = (await list(admin, `&link_type=order&link_id=${order.id}`)).map((i) => i.id);
    expect(ids.sort()).toEqual([photo, signature].sort());
  });

  it("DR31: an image of a proof the server refused is not listed and cannot be opened", async () => {
    const order = await orderOf();
    const refused = await proofImage(order, { verdict: "rejected" });
    expect(await list(admin, `&link_type=order&link_id=${order.id}`)).toEqual([]);
    expect((await call("GET", fileUrl({ source: "proof", id: refused }), admin)).statusCode).toBe(
      404,
    );
  });

  it("DR31: the invoice of a company links the company, of a private or light account the account", async () => {
    const guest = (
      await one(
        "insert into core.accounts (kind, role, phone_e164) values ('customer', 'individual', '+21620999001') returning id",
      )
    ).id as string;
    const mine = await invoice({ customerId: guest, buyer: "Client de passage" });
    const item = (await list(admin)).find((i) => i.id === mine.id)!;
    expect(item.link).toEqual({ type: "customer", id: guest, label: "Client de passage" });
    // a customer document of an account with no name yet
    const doc = await added(admin, "customer_document", guest);
    expect(doc.link).toEqual({ type: "customer", id: guest, label: "" });
  });

  it("DR31: search by name, number or label, case ignored; wildcards are text", async () => {
    const co = await company("Zed 100% Under_score Back\\slash Store");
    const doc = await upload(admin, { kind: "customer_document", link_id: co }, [
      pdf("Attestation Fiscale.pdf"),
    ]);
    const id = doc.json().id as string;
    const bill = await invoice({ companyId: co, buyer: "Zed Facturation" });
    const ids = async (query: string) => (await list(admin, query)).map((i) => i.id).sort();
    const search = (text: string) => ids(`&q=${encodeURIComponent(text)}`);
    expect(await search("tation fisc")).toEqual([id]);
    expect(await search("  zed 100% under_score  ")).toEqual([id]);
    expect(await search("back\\slash")).toEqual([id]);
    expect(await search(bill.number.toLowerCase())).toEqual([bill.id]);
    expect(await search("zed facturation")).toEqual([bill.id]);
    // a part of the name of a proof image, across the number and its end
    const order = await orderOf();
    const image = await proofImage(order);
    for (const text of [order.tracking.toLowerCase(), `${order.tracking.slice(4)}-pho`])
      expect(await search(text), text).toEqual([image]);
    // RV-22: a NUL is no text of the database
    for (const url of ["/v1/documents?q=a%00b", "/v1/document-links?kind=contract&q=a%00b"])
      expect(errorOf(await call("GET", url, admin)), url).toEqual([
        400,
        "VALIDATION_FAILED",
        field("q", "invalid"),
      ]);
    // no wildcard: these would match something as LIKE patterns
    expect(await search("Zed%Store")).toEqual([]);
    expect(await search("Attestation_Fiscale")).toEqual([]);
    // only spaces is no filter
    expect((await search("   ")).length).toBeGreaterThan(5);
    // the label of the reader's language: a kind matches as well as the text
    const contracts = (await list(admin, "&kind=contract")).map((i) => i.id);
    expect(await search("zzzz")).toEqual([]);
    expect(await ids("&q=zzzz&match_kind=contract")).toEqual([...contracts].sort());
    expect(await ids(`&q=tation&match_kind=contract`)).toEqual([...contracts, id].sort());
    // ignored without q; and the kind filter still applies
    expect((await ids("&match_kind=contract")).length).toBeGreaterThan(contracts.length);
    expect(await ids("&q=zzzz&match_kind=contract&kind=invoice")).toEqual([]);
    expect(await ids(`&q=zed&kind=customer_document&kind=invoice`)).toEqual([id, bill.id].sort());
  });

  it("DR31: search and filters reach every source", async () => {
    const order = await orderOf();
    const image = await proofImage(order);
    expect((await list(admin, `&q=${order.tracking}`)).map((i) => i.id)).toEqual([image]);
    const papers = await application({ name: "Unique Candidat Papiers", kinds: ["licence"] });
    for (const query of [
      "&q=unique%20candidat",
      `&q=${papers.reference}-licence`,
      `&link_type=driver&link_id=${papers.driver}`,
    ])
      expect((await list(admin, query)).map((i) => i.id)).toEqual([papers.files.licence]);
    expect(
      (await list(admin, `&link_type=vehicle&link_id=${targets.vehicle_document}`)).map(
        (i) => i.kind,
      ),
    ).toContain("vehicle_document");
    // the link type counts as much as the id
    expect(await list(admin, `&link_type=order&link_id=${papers.driver}`)).toEqual([]);
    for (const query of [`&link_type=order`, `&link_id=${order.id}`])
      expect((await call("GET", `/v1/documents?limit=10${query}`, admin)).statusCode).toBe(400);
    expect((await call("GET", "/v1/documents?cursor=nope", admin)).statusCode).toBe(400);
  });

  it("DR31: newest first, paged across the sources with no gap and no double, microseconds kept", async () => {
    const co = await company("Societe Pagination");
    const order = await orderOf();
    const driver = await account(testDb, "driver");
    await q("update core.accounts set full_name = 'Societe Pagination' where id = $1", [driver]);
    const at = (micro: number) => `2031-05-01T10:00:00.${String(micro).padStart(6, "0")}Z`;
    const bill = await invoice({ companyId: co, buyer: "Societe Pagination", at: at(2) });
    const bill2 = await invoice({ companyId: co, buyer: "Societe Pagination", at: at(7) });
    const note = await creditNote(bill.id, "issued", at(3));
    const image = await proofImage(order, { at: at(4) });
    const seeded = async (micro: number) => {
      const id = (await added(admin, "customer_document", co)).id as string;
      await q("update core.documents set created_at = $2 where id = $1", [id, at(micro)]);
      return id;
    };
    const u1 = await seeded(1);
    // two at the same instant: the id decides
    const u5 = await seeded(5);
    const u5b = await seeded(5);
    const u6 = await seeded(6);
    const expected = [bill2.id, u6, ...[u5, u5b].sort().reverse(), image, note.id, bill.id, u1];
    const wanted = new Set(expected);
    for (const limit of [1, 2, 3, 100]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const r: Res = await call(
          "GET",
          `/v1/documents?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`,
          admin,
        );
        expect(r.statusCode).toBe(200);
        expect(r.json().items.length).toBeLessThanOrEqual(limit);
        seen.push(...r.json().items.map((i: Json) => i.id));
        cursor = r.json().next_cursor;
      } while (cursor);
      expect(new Set(seen).size, String(limit)).toBe(seen.length);
      expect(
        seen.filter((id) => wanted.has(id)),
        String(limit),
      ).toEqual(expected);
    }
  }, 60_000);
});

// ---- the links ------------------------------------------------------------------------------------------------------------------------

describe("DR31 GES-02: what a new document can be linked to", () => {
  const links = (who: Who, kind: string, text: string) =>
    call("GET", `/v1/document-links?kind=${kind}&q=${encodeURIComponent(text)}`, who);
  const found = async (kind: string, text: string) => {
    const r = await links(admin, kind, text);
    expect(r.statusCode, r.rawPayload.toString()).toBe(200);
    matches("/v1/document-links", "get", r);
    return (r.json().items as Json[]).map((i) => [i.id, i.label]);
  };

  it("DR31: 403 for a kind the role may not add, for every role", async () => {
    expect((await call("GET", "/v1/document-links?kind=contract&q=ab")).statusCode).toBe(401);
    for (const kind of DOCUMENT_UPLOAD_KINDS)
      for (const role of SIGNED_IN) {
        const may = WRITE_ROUTE.includes(role) && addableKinds(role as DocumentRole).includes(kind);
        expect((await links(people[role], kind, "ab")).statusCode, `${role} ${kind}`).toBe(
          may ? 200 : 403,
        );
      }
  }, 60_000);

  it("DR31: orders by the start of the number, customers by name or exact phone, drivers by name; names only, at most 10", async () => {
    const order = await orderOf();
    expect(await found("order_document", order.tracking.slice(0, 6).toLowerCase())).toContainEqual([
      order.id,
      order.tracking,
    ]);
    expect(await found("order_document", order.tracking.slice(3))).toEqual([]);

    const co = await company("Quartz Commerce");
    const closed = await company("Quartz Fermee", "closed");
    const private_ = await person("individual", "Quartz Particulier");
    const { phone_e164 } = await one("select phone_e164 from core.accounts where id = $1", [
      private_.id,
    ]);
    expect((await found("customer_document", "quartz")).map((f) => f[0]).sort()).toEqual(
      [co, closed, private_.id].sort(),
    );
    expect(await found("customer_document", phone_e164)).toEqual([
      [private_.id, "Quartz Particulier"],
    ]);
    for (const typed of [phone_e164.slice(4), `${phone_e164.slice(4, 6)} ${phone_e164.slice(6)}`])
      expect(await found("customer_document", typed), typed).toEqual([
        [private_.id, "Quartz Particulier"],
      ]);
    expect(await found("customer_document", phone_e164.slice(0, -1))).toEqual([]);
    expect(await found("contract", "quartz")).toEqual([[co, "Quartz Commerce"]]);
    expect(await found("contract", phone_e164)).toEqual([]);
    const member = await person("merchant", "Quartz Membre");
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [co, member.id],
    );
    const theirs = await one("select phone_e164 from core.accounts where id = $1", [member.id]);
    for (const kind of ["customer_document", "contract"])
      // the member is also in the company every merchant of this file has
      expect(await found(kind, theirs.phone_e164.slice(4)), kind).toContainEqual([
        co,
        "Quartz Commerce",
      ]);
    expect(await found("customer_document", "Qu%tz")).toEqual([]);
    expect(await found("customer_document", "Quart_")).toEqual([]);

    const driver = await account(testDb, "driver");
    await q("update core.accounts set full_name = 'Quartz Chauffeur' where id = $1", [driver]);
    expect(await found("driver_document", "quartz chau")).toEqual([[driver, "Quartz Chauffeur"]]);
    // GES-03: a vehicle document goes to a vehicle, found by its driver or by its plate, with or without the spaces
    const vehicle = await vehicleOf(driver, "333 TU 4444", "Moto Quartz");
    for (const text of ["quartz chau", "333TU4444", "333 tu"])
      expect(await found("vehicle_document", text), text).toEqual([
        [vehicle, "333 TU 4444 · Moto Quartz · Quartz Chauffeur"],
      ]);
    for (let i = 0; i < 12; i += 1) await company(`Onyx ${i}`);
    expect((await found("customer_document", "onyx")).length).toBe(10);
    expect((await links(admin, "contract", "a")).statusCode).toBe(400);
  });
});

// ---- adding ---------------------------------------------------------------------------------------------------------------------------

describe("DR31 GES-02: adding a document", () => {
  it("DR31: the file is checked, scanned, stored under document/ and named by its cleaned name", async () => {
    const r = await upload(admin, { kind: "contract", link_id: targets.contract }, [
      pdf("../../عقد.exe"),
    ]);
    expect(r.statusCode).toBe(201);
    expect(r.json().name).toBe("عقد.exe.pdf");
    const row = await one(
      `select f.storage_key, f.scanned_at, f.file_name, d.created_by from core.documents d join core.files f on f.id = d.file_id
        where d.id = $1`,
      [r.json().id],
    );
    expect(row.storage_key).toMatch(/^document\/[0-9a-f-]{36}$/);
    expect(row.scanned_at).not.toBeNull();
    expect(row.created_by).toBe(admin.id);
    const file = await call("GET", fileUrl(r.json()), admin);
    expect(file.rawPayload.equals(pdf().bytes)).toBe(true);
  });

  it("T59 DR31: 400 on the file and on expires_on, 422 on the link and an infected file, 503 when the scan or the store is down: nothing stored", async () => {
    const before = [files.objects.size, await count("core.documents")];
    const fields = { kind: "order_document", link_id: targets.order_document };
    const on = (parts: Part[], f: Record<string, string> = fields) => upload(admin, f, parts);
    const bad = (name: string, reason: string) => [400, "VALIDATION_FAILED", field(name, reason)];
    expect(errorOf(await on([]))).toEqual(bad("file", "required"));
    expect(errorOf(await on([pdf(), pdf()]))).toEqual(bad("file", "tooMany"));
    expect(
      errorOf(await on([{ bytes: Buffer.from("<!doctype html>"), filename: "a.pdf" }])),
    ).toEqual(bad("file", "badType"));
    expect(errorOf(await on([pdf("a.pdf", MB5 + 1)]))).toEqual(bad("file", "tooLarge"));
    for (const kind of ["order_document", "customer_document"] as const)
      expect(
        errorOf(await on([pdf()], { kind, link_id: targets[kind], expires_on: "2031-01-01" })),
      ).toEqual(bad("expires_on", "invalid"));
    expect((await on([pdf()], { ...fields, expires_on: "2031-02-30" })).statusCode).toBe(400);
    expect((await on([pdf()], { kind: "invoice", link_id: targets.contract })).statusCode).toBe(
      400,
    );

    const notFound = [422, "RULE_REFUSED", field("link_id", "linkNotFound")];
    const closedCompany = await company("Fermee", "closed");
    const closedPerson = await account(testDb, "individual", "closed");
    const closedDriver = await account(testDb, "driver", "closed");
    const wrong: [string, string][] = [
      ["order_document", randomUUID()],
      ["order_document", targets.contract],
      ["customer_document", targets.order_document],
      ["customer_document", targets.driver_document],
      ["customer_document", closedPerson],
      ["contract", closedCompany],
      ["contract", people.individual.id],
      ["driver_document", admin.id],
      ["driver_document", closedDriver],
      ["vehicle_document", targets.contract],
      ["vehicle_document", targets.driver_document],
      ["driver_document", targets.vehicle_document],
    ];
    for (const [kind, link_id] of wrong)
      expect(errorOf(await on([pdf()], { kind, link_id })), `${kind} ${link_id}`).toEqual(notFound);

    const virus = { bytes: Buffer.concat([SAMPLES["application/pdf"], Buffer.from(EICAR)]) };
    expect(errorOf(await on([virus]))).toEqual([422, "RULE_REFUSED", field("file", "infected")]);
    scanner.down = true;
    expect(errorOf(await on([pdf()]))).toEqual([
      503,
      "PROVIDER_UNAVAILABLE",
      field("file", "scanUnavailable"),
    ]);
    scanner.down = false;
    files.down = true;
    expect(errorOf(await on([pdf()]))).toEqual([
      503,
      "PROVIDER_UNAVAILABLE",
      field("file", "storeUnavailable"),
    ]);
    files.down = false;
    expect([files.objects.size, await count("core.documents")]).toEqual(before);
  });

  it("DR31: the refusals come before the scan", async () => {
    const scans = scanner.scanned.length;
    await upload(admin, { kind: "order_document", link_id: randomUUID() });
    await upload(people.hr, { kind: "contract", link_id: targets.contract });
    expect(scanner.scanned.length).toBe(scans);
  });

  it("DR31: an addition is in the audit log, with ids only", async () => {
    const doc = await added(people.logistics, "driver_document");
    expect(await auditOf("document.added", doc.id as string)).toEqual([
      {
        actor_id: people.logistics.id,
        actor_role: "logistics",
        entity: "document",
        details: { kind: "driver_document", link_id: (doc.link as { id: string }).id },
      },
    ]);
  });

  it("DR31: an expiry date is kept and shown", async () => {
    const doc = await added(admin, "vehicle_document", undefined, { expires_on: "2031-06-30" });
    expect(doc.expires_on).toBe("2031-06-30");
    expect((await list(admin)).find((i) => i.id === doc.id)!.expires_on).toBe("2031-06-30");
  });

  it("DR31 R202: the same key and file answer the first 201 and store nothing more", async () => {
    const key = randomUUID();
    const fields = { kind: "order_document", link_id: targets.order_document };
    const first = await upload(admin, fields, [pdf()], key);
    const before = [files.objects.size, await count("core.documents")];
    const second = await upload(admin, fields, [pdf()], key);
    expect([second.statusCode, second.json()]).toEqual([201, first.json()]);
    expect([files.objects.size, await count("core.documents")]).toEqual(before);
    expect((await upload(admin, fields, [pdf("x.pdf", 4_000)], key)).statusCode).toBe(409);
  });

  it("DR31: a failed database write removes the object", async () => {
    const objects = files.objects.size;
    await q(
      `create function public.boom() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$`,
    );
    await q(
      "create trigger boom before insert on core.documents for each row execute function public.boom()",
    );
    try {
      const r = await upload(admin, { kind: "order_document", link_id: targets.order_document });
      expect(r.statusCode).toBe(500);
    } finally {
      await q("drop trigger boom on core.documents");
      await q("drop function public.boom()");
    }
    expect(files.objects.size).toBe(objects);
  });

  it("DR31: a store that is down answers 503 on opening, for every source", async () => {
    files.down = true;
    for (const doc of world) {
      const r = await call("GET", fileUrl(doc), adderOf(doc.kind));
      // invoices, credit notes and COD statements are made on each call: they need no store
      expect(r.statusCode, doc.source).toBe(
        ["invoice", "credit_note", "cod_statement"].includes(doc.source) ? 200 : 503,
      );
    }
  });
});

// ---- retention ------------------------------------------------------------------------------------------------------------------------

describe("DR31 GES-02: how long an upload is kept", () => {
  const COLUMNS = [
    "document_order_months",
    "document_customer_months",
    "document_contract_months",
    "document_driver_months",
    "document_vehicle_months",
    "document_staff_months",
  ];
  const set = (column: string, value: number | null) =>
    q(`update core.pricing_settings set ${column} = $1`, [value]);
  const erase = () => runProofFileErasure(workerDb, files);
  const aged = async (kind: DocumentUploadKind, age: string, expires?: string) => {
    const id = (await added(adderOf(kind), kind)).id as string;
    await q(`update core.documents set created_at = now() - $2::interval where id = $1`, [id, age]);
    if (expires)
      await q(
        `update core.documents set expires_on = ((now() - $2::interval) at time zone 'Africa/Tunis')::date where id = $1`,
        [id, expires],
      );
    const { key, file } = await one(
      "select f.storage_key as key, f.id as file from core.documents d join core.files f on f.id = d.file_id where d.id = $1",
      [id],
    );
    return { id, key: key as string, file: file as string };
  };
  const gone = async (d: { id: string; key: string; file: string }) => {
    const rows =
      (await count("core.documents where id = $1", [d.id])) +
      (await count("core.files where id = $1", [d.file]));
    if (rows === 0) expect(files.objects.has(d.key)).toBe(false);
    else expect([rows, files.objects.has(d.key)]).toEqual([2, true]);
    return rows === 0;
  };

  it("DR31: with no period decided nothing is erased, even a 50 year old document", async () => {
    for (const column of COLUMNS) await set(column, null);
    const docs = [];
    for (const kind of DOCUMENT_UPLOAD_KINDS) docs.push(await aged(kind, "50 years"));
    await erase();
    for (const d of docs) expect(await gone(d)).toBe(false);
  });

  it("DR31: a period erases exactly what passed it, the expiry date counting when later, a removed document too", async () => {
    for (const column of COLUMNS) await set(column, null);
    const past = await aged("contract", "6 months 2 days");
    const recent = await aged("contract", "5 months 27 days");
    const stillValid = await aged("contract", "3 years", "5 months 27 days");
    const expiredLong = await aged("contract", "3 years", "6 months 2 days");
    const removed = await aged("contract", "1 year");
    expect((await call("DELETE", `/v1/documents/${removed.id}`, admin)).statusCode).toBe(204);
    const otherKind = await aged("vehicle_document", "3 years");
    await set("document_contract_months", 6);
    await erase();
    for (const d of [past, expiredLong, removed]) expect(await gone(d)).toBe(true);
    for (const d of [recent, stillValid, otherKind]) expect(await gone(d)).toBe(false);
    for (const d of [past, expiredLong, removed])
      expect(await auditOf("document.erased", d.id)).toEqual([
        { actor_id: null, actor_role: null, entity: "document", details: { kind: "contract" } },
      ]);
    // each setting erases its own kind
    // GES-07, GES-10: a receipt and a purchase file have no setting (never erased)
    const withSetting = DOCUMENT_UPLOAD_KINDS.filter(
      (kind) => kind !== "expense_receipt" && kind !== "purchase_document",
    );
    for (const [i, kind] of withSetting.entries()) {
      for (const column of COLUMNS) await set(column, null);
      const mine = await aged(kind, "3 years");
      const others = await aged(withSetting[(i + 1) % withSetting.length]!, "3 years");
      await set(COLUMNS[i]!, 1);
      await erase();
      expect([await gone(mine), await gone(others)], kind).toEqual([true, false]);
    }
    for (const column of COLUMNS) await set(column, null);
  }, 60_000);

  it("DR31 R105: closing a private account erases that person's documents, and only those", async () => {
    const leaving = await person("individual", "Partante Test");
    const staying = await person("individual", "Restante Test");
    const read = async (link: string) => {
      const id = (await added(admin, "customer_document", link)).id as string;
      const row = await one(
        "select f.storage_key as key, f.id as file from core.documents d join core.files f on f.id = d.file_id where d.id = $1",
        [id],
      );
      return { id, key: row.key as string, file: row.file as string };
    };
    const mine = [await read(leaving.id), await read(leaving.id)];
    expect((await call("DELETE", `/v1/documents/${mine[1]!.id}`, admin)).statusCode).toBe(204);
    const others = [await read(staying.id), await read(targets.customer_document)];
    const order = await added(admin, "order_document");
    mine.push(await read(leaving.id));
    const outcome = await db.withActor(
      { userId: leaving.id, accountId: leaving.id, role: "individual" },
      async (tx) => (await tx.execute(sql`select core.close_account() as o`)).rows[0],
    );
    expect(outcome).toEqual({ o: "closed" });
    // in the closing transaction: the rows are gone before any worker pass
    expect(await count("core.documents where account_id = $1", [leaving.id])).toBe(0);
    await erase();
    for (const d of mine) expect(await gone(d)).toBe(true);
    for (const d of others) expect(await gone(d)).toBe(false);
    expect(await count("core.documents where id = $1", [order.id])).toBe(1);
    expect((await auditOf("document.erased", mine[0]!.id)).length).toBe(1);
    // nothing can be added to a closed account
    expect(
      (await upload(admin, { kind: "customer_document", link_id: leaving.id })).statusCode,
    ).toBe(422);
  });

  it("DR31: another erasure job never deletes a library file", async () => {
    const id = (await added(admin, "order_document")).id as string;
    const { file_id } = await one("select file_id from core.documents where id = $1", [id]);
    await q("begin");
    try {
      await q("set local role fastgo_account_eraser");
      expect((await q("delete from core.files where id = $1", [file_id])).rowCount).toBe(0);
    } finally {
      await q("rollback");
    }
  });

  it("DR31: no audit entry holds a file name or a person's name", async () => {
    const all = await q(
      "select details::text as d, entity_id from gestion.audit_events where action like 'document.%'",
    );
    expect(all.rows.length).toBeGreaterThan(10);
    for (const row of all.rows) expect(row.d).not.toMatch(/piece|\.pdf|Livreur|Test|Societe/);
  });
});

// ---- the volume -----------------------------------------------------------------------------------------------------------------------

describe("DR31 GES-02: the cost of the list", () => {
  const ROWS = 10_000;
  /** Room for reading a small table once (about 3 500 pages here). A walk through every image is several pages each. */
  const BOUND = 7_000;

  /** The pages of the database one statement reads, everything it calls included: no clock, so no flake. */
  const pagesOf = (
    link: string | null,
    linkId: string | null,
    text: string | null,
    only?: string,
    source = "document_proofs",
  ) =>
    db.withActor({ userId: admin.id, accountId: admin.id, role: "admin" }, async (tx) => {
      const r = await tx.execute(
        sql`explain (analyze, buffers, format json) select * from ${sql.raw(`core.${source}`)}(null, ${text}::text, null, ${link}::text,
              ${linkId}::uuid, null, null, 51, ${only ?? null}::uuid)`,
      );
      const plan = (r.rows[0] as { "QUERY PLAN": { Plan: Record<string, number> }[] })[
        "QUERY PLAN"
      ][0]!.Plan;
      return {
        pages: plan["Shared Hit Blocks"]! + plan["Shared Read Blocks"]!,
        rows: plan["Actual Rows"]!,
      };
    });

  it("DR31: a filter starts from what it names and never walks every proof", async () => {
    const order = await orderOf();
    const image = await proofImage(order);
    const mission = await one(
      "select mission_id, driver_id from core.mission_photos where id = $1",
      [image],
    );
    await replica(async () => {
      await q(
        "create temp table seeded as select n, gen_random_uuid() as o, gen_random_uuid() as p, gen_random_uuid() as f, gen_random_uuid() as pr from generate_series(1, $1::int) n",
        [ROWS],
      );
      await q(
        `insert into core.orders select (jsonb_populate_record(src, jsonb_build_object('id', s.o, 'tracking_number',
            'FG-V' || lpad((s.n / 10000)::text, 3, '0') || '-' || lpad((s.n % 10000)::text, 4, '0')))).* from core.orders src, seeded s where src.id = $1`,
        [order.id],
      );
      await q(
        `insert into core.parcels select (jsonb_populate_record(src, jsonb_build_object('id', s.p, 'order_id', s.o))).* from core.parcels src, seeded s where src.id = $1`,
        [order.parcels[0]],
      );
      await q(
        `insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at)
         select f, 'photo/' || f, 'image/jpeg', 1000, repeat('a', 64), now(), now() from seeded`,
      );
      await q(
        `insert into core.mission_photos (mission_id, file_id, driver_id, created_at) select $1, f, $2, now() - n * interval '1 minute' from seeded`,
        [mission.mission_id, mission.driver_id],
      );
      await q(
        "insert into core.proofs (id, parcel_id, kind, file_id) select pr, p, 'photo', f from seeded",
      );
      await q(
        `insert into core.proof_attempts (parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline,
            offline_failed_attempts, verdict, proof_id)
         select p, $1, $2, gen_random_uuid(), now(), now(), false, 0, 'verified', pr from seeded`,
        [mission.mission_id, mission.driver_id],
      );
      await q("drop table seeded");
    });
    await q(
      "analyze core.orders, core.parcels, core.files, core.mission_photos, core.proofs, core.proof_attempts",
    );

    const byOrder = await pagesOf("order", order.id, null);
    expect(byOrder.rows).toBe(1);
    expect(byOrder.pages).toBeLessThan(BOUND);
    const one_ = await pagesOf(null, null, null, image);
    expect(one_.rows).toBe(1);
    expect(one_.pages).toBeLessThan(BOUND);
    // a text reads the tracking numbers once, then only the orders it names
    for (const [text, rows] of [
      [order.tracking, 1],
      ["zzzz", 0],
    ] as const) {
      const found = await pagesOf(null, null, text);
      expect(found.rows, text).toBe(rows);
      expect(found.pages, text).toBeLessThan(BOUND);
    }
    expect((await pagesOf("customer", merchants.userA, null)).pages).toBeLessThan(BOUND);
    // a page of the whole list: 51 images, not all of them
    const page = await pagesOf(null, null, null);
    expect(page.rows).toBe(51);
    expect(page.pages).toBeLessThan(BOUND);
  }, 60_000);

  it("DR31 DR21: a page of the claim files, a claim and one file never walk every claim file", async () => {
    const order = await orderOf();
    const claim = await claimFile(order.id, admin.id);
    await replica(async () => {
      await q(
        `create temp table claimed as select n, gen_random_uuid() as t, gen_random_uuid() as m, gen_random_uuid() as f
           from generate_series(1, $1::int) n`,
        [ROWS],
      );
      await q(
        // replica role: the trigger that stamps a claim's times (0194) does not run
        "insert into core.tickets (id, order_id, opened_by, category, claim_reopen_days, claim_answer_hours) select t, $1, $2, 'damage', 30, 48 from claimed",
        [order.id, admin.id],
      );
      await q(
        `insert into core.ticket_messages (id, ticket_id, author_id, body, is_internal, author_kind, created_at)
         select m, t, $1, 'texte', false, 'staff', now() from claimed`,
        [admin.id],
      );
      await q(
        `insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at, file_name)
         select f, 'claim/' || f, 'image/jpeg', 1000, repeat('a', 64), now(), now() - n * interval '1 minute', 'constat.jpg' from claimed`,
      );
      await q(
        "insert into core.ticket_files (ticket_id, file_id, message_id, position) select t, f, m, 1 from claimed",
      );
      await q("drop table claimed");
    });
    await q("analyze core.files, core.tickets, core.ticket_messages, core.ticket_files");
    const read = (link: string | null, linkId: string | null, only?: string) =>
      pagesOf(link, linkId, null, only, "document_claim_files");
    for (const found of [await read("claim", claim.ticket), await read(null, null, claim.id)]) {
      expect(found.rows).toBe(1);
      expect(found.pages).toBeLessThan(BOUND);
    }
    const page = await read(null, null);
    expect(page.rows).toBe(51);
    expect(page.pages).toBeLessThan(BOUND);
  }, 60_000);
});

// ---- GES-10: the four new kinds -----------------------------------------------------------------------------------------------------

describe("GES-10 GES-02 DR31: purchase files, claim files, payment proofs and COD statements", () => {
  const ids = async (who: Who, query = "") => (await list(who, query)).map((i) => i.id as string);
  const status = async (who: Who, source: string, id: string) =>
    (await call("GET", fileUrl({ source, id }), who)).statusCode;

  it("DR31 DR21 DR26 DR30: claim files, proofs and statements are read by exactly the staff their own route answers", async () => {
    const seeded = await individual(testDb);
    const owner = await signIn(seeded.owner, "individual");
    const merchant = await person("merchant", "Marchand Fictif");
    const { company_id } = await one(
      "select company_id from core.company_members where account_id = $1",
      [merchant.id],
    );
    const order = await seedOrder(testDb, merchants, seeded, { segment: "b2c" });
    const claim = await claimFile(order.id, people.admin.id, { name: "Constat Client.pdf" });
    const bill = await invoice({ customerId: owner.id });
    const payment = await paymentProof(bill.id);
    const payout = await codPayout(company_id as string);
    const cases = [
      {
        source: "claim_file",
        id: claim.id,
        own: `/v1/tickets/${claim.ref}/attachments/${claim.id}`,
        owner,
      },
      { source: "payment_proof", id: payment, own: `/v1/payments/${payment}/proof`, owner },
      {
        source: "cod_statement",
        id: payout.id,
        own: `/v1/cod-payouts/${payout.id}/pdf`,
        owner: merchant,
      },
    ];
    for (const c of cases) {
      const staffOwn: Role[] = [];
      const staffLibrary: Role[] = [];
      for (const who of [...SIGNED_IN.map((role) => people[role]), owner, merchant]) {
        const own = await call("GET", c.own, who);
        const library = await call("GET", fileUrl(c), who);
        if (!READ_ROUTE.includes(who.role)) {
          expect((await call("GET", "/v1/documents", who)).statusCode).toBe(403);
          expect(library.statusCode, `${who.role} ${c.source}`).toBe(403);
          continue;
        }
        const listed = (await ids(who)).includes(c.id);
        expect(library.statusCode, `${who.role} ${c.source}`).toBe(listed ? 200 : 404);
        if (own.statusCode === 200) staffOwn.push(who.role);
        if (!listed) continue;
        staffLibrary.push(who.role);
        const item = (await list(who, `&kind=${c.source}`)).find((i) => i.id === c.id)!;
        expect(library.rawPayload.equals(own.rawPayload), c.source).toBe(true);
        expect(library.headers["content-type"]).toBe(own.headers["content-type"]);
        expect(library.headers["content-disposition"]).toContain(`filename="${item.name}"`);
        // the route of a payment proof names no file of its own
        if (c.source !== "payment_proof")
          expect(own.headers["content-disposition"], c.source).toContain(`filename="${item.name}"`);
      }
      expect(staffLibrary.sort(), c.source).toEqual(staffOwn.sort());
      expect(staffOwn.length, c.source).toBeGreaterThan(0);
      // the owner reads it by its own route only
      expect((await call("GET", c.own, c.owner)).statusCode, c.source).toBe(
        c.source === "payment_proof" ? 403 : 200,
      );
    }
    const items = await list(people.accountant);
    const item = (id: string) => items.find((i) => i.id === id);
    expect(item(claim.id)).toMatchObject({
      name: "Constat Client.pdf",
      content_type: "application/pdf",
      link: { type: "claim", id: claim.ticket, label: claim.ref },
      keep_months: null,
      expires_on: null,
      can_remove: false,
    });
    expect(item(payment)).toMatchObject({
      name: `${bill.number}-payment.pdf`,
      link: { type: "customer", id: owner.id, label: "Acheteur Fictif" },
      keep_months: 120,
      can_remove: false,
    });
    expect(item(payout.id)).toMatchObject({
      name: `cod-${payout.day}.pdf`,
      link: { type: "customer", id: company_id },
      keep_months: 120,
      can_remove: false,
    });
    // nothing of these is removed here
    for (const c of cases)
      expect((await call("DELETE", `/v1/documents/${c.id}`, admin)).statusCode, c.source).toBe(404);
  }, 120_000);

  it("DR31 DR21 T30: a contact file, an unsent upload and a refused file are no documents; an internal note's file is the staff's", async () => {
    const seeded = await individual(testDb);
    const owner = await signIn(seeded.owner, "individual");
    const order = await seedOrder(testDb, merchants, seeded, { segment: "b2c" });
    const note = await claimFile(order.id, admin.id, { internal: true });
    const refused = await claimFile(order.id, admin.id);
    await q("update core.files set scanned_at = null, refused_at = now() where id = $1", [
      refused.id,
    ]);
    const form = await one(
      "insert into core.tickets (order_id, opened_by, category) values (null, null, 'contact') returning id",
    );
    const contact = await ticketFile(form.id as string, null, null);
    // a note on a contact request carries files too: still linked to no order
    const noted = await claimFile(order.id, admin.id, { category: "contact" });
    const unsent = await storedFile("claim", "application/pdf", pdf().bytes);
    await q(
      "insert into core.claim_uploads (file_id, account_id, created_at) values ($1, $2, now())",
      [unsent.id, admin.id],
    );
    for (const who of [admin, people.accountant]) {
      const seen = await ids(who, "&kind=claim_file");
      expect(seen).toContain(note.id);
      for (const id of [refused.id, contact, noted.id, unsent.id]) {
        expect(seen).not.toContain(id);
        expect(await status(who, "claim_file", id)).toBe(404);
      }
      expect(await status(who, "claim_file", note.id)).toBe(200);
    }
    expect(
      (await call("GET", `/v1/tickets/${note.ref}/attachments/${note.id}`, owner)).statusCode,
    ).toBe(404);
  });

  it("DR31 R608: the proof of a canceled payment stays", async () => {
    const bill = await invoice({});
    const payment = await paymentProof(bill.id, undefined, true);
    expect(await ids(people.accountant, "&kind=payment_proof")).toContain(payment);
    expect(await status(people.accountant, "payment_proof", payment)).toBe(200);
  });

  it("GES-10 XA10: a purchase file is added in a closed month, stays there, goes with its purchase and no period erases it", async () => {
    const bought = await purchase("Imprimerie Fictive", "IF-9", "2029-03-04");
    await q(
      `insert into gestion.accounting_closings (month, closed_by, closed_at, open_cash_sessions, undecided_counts, ttn_pending)
       values ('2029-03-01', $1, now(), 0, 0, 0)`,
      [people.accountant.id],
    );
    const doc = await added(people.accountant, "purchase_document", bought);
    expect(doc).toMatchObject({
      can_remove: false,
      keep_months: 120,
      link: { type: "purchase", id: bought, label: "2029-03-04 · Imprimerie Fictive · IF-9" },
    });
    for (const who of [people.accountant, admin])
      expect(errorOf(await call("DELETE", `/v1/documents/${doc.id}`, who))).toEqual([
        409,
        "STATE_CONFLICT",
        field("id", "monthClosed"),
      ]);
    const onPurchase = async () =>
      (await call("GET", `/v1/supplier-purchases/${bought}`, people.accountant)).json();
    expect((await onPurchase()).documents).toEqual([
      { id: doc.id, name: "piece.pdf", content_type: "application/pdf" },
    ]);
    for (const column of ["document_order_months", "document_vehicle_months"])
      await q(`update core.pricing_settings set ${column} = 1`);
    await q("update core.documents set created_at = now() - interval '50 years' where id = $1", [
      doc.id,
    ]);
    await runProofFileErasure(workerDb, files);
    expect(await count("core.documents where id = $1", [doc.id])).toBe(1);
    for (const column of ["document_order_months", "document_vehicle_months"])
      await q(`update core.pricing_settings set ${column} = null`);
    // the guard of 0143 keeps the closings: the trigger is off for this throw-away row
    await q("alter table gestion.accounting_closings disable trigger user");
    await q("delete from gestion.accounting_closings where month = '2029-03-01'");
    await q("alter table gestion.accounting_closings enable trigger user");

    await q(
      "update gestion.supplier_purchases set removed_at = now(), removed_by = $2 where id = $1",
      [bought, people.accountant.id],
    );
    expect(await ids(admin, `&link_type=purchase&link_id=${bought}`)).toEqual([]);
    expect(await status(admin, "upload", doc.id as string)).toBe(404);
    expect((await call("DELETE", `/v1/documents/${doc.id}`, admin)).statusCode).toBe(404);
    expect(errorOf(await upload(admin, { kind: "purchase_document", link_id: bought }))).toEqual([
      422,
      "RULE_REFUSED",
      field("link_id", "linkNotFound"),
    ]);
  });

  it("GES-10: a purchase to link to is found by supplier, number or day, newest first, 10 at most", async () => {
    const found = async (text: string) =>
      (
        await call(
          "GET",
          `/v1/document-links?kind=purchase_document&q=${encodeURIComponent(text)}`,
          people.accountant,
        )
      ).json().items as Json[];
    const older = await purchase("Pneus Onyx", "PO-1", "2028-05-01");
    const newer = await purchase("Pneus Onyx", null, "2028-06-01");
    const gone = await purchase("Pneus Onyx", null, "2028-07-01");
    await q(
      "update gestion.supplier_purchases set removed_at = now(), removed_by = $2 where id = $1",
      [gone, people.accountant.id],
    );
    expect(await found("onyx")).toEqual([
      { id: newer, label: "2028-06-01 · Pneus Onyx" },
      { id: older, label: "2028-05-01 · Pneus Onyx · PO-1" },
    ]);
    for (const text of ["po-1", "2028-05-01"])
      expect(
        (await found(text)).map((f) => f.id),
        text,
      ).toEqual([older]);
    for (let i = 0; i < 12; i += 1) await purchase(`Dix ${i}`, null);
    expect((await found("dix")).length).toBe(10);
  });

  it("DR31: search by tracking number, invoice number, supplier and company reaches the new sources", async () => {
    const co = await company("Societe Recherche Fictive");
    const order = await orderOf();
    const claim = await claimFile(order.id, admin.id);
    const bill = await invoice({ companyId: co, buyer: "Acheteur Recherche" });
    const payment = await paymentProof(bill.id);
    const payout = await codPayout(co);
    const bought = await purchase("Papeterie Recherche", "REF-77");
    const doc = (await added(admin, "purchase_document", bought)).id as string;
    const search = async (text: string, who = people.accountant) =>
      (await ids(who, `&q=${encodeURIComponent(text)}`)).sort();
    expect(await search(order.tracking.toLowerCase())).toEqual([claim.id]);
    expect(await search(claim.ref)).toEqual([claim.id]);
    expect(await search(`${bill.number}-payment`)).toEqual([payment]);
    expect(await search("acheteur recherche")).toEqual([bill.id, payment].sort());
    expect(await search("societe recherche")).toEqual([payout.id]);
    expect(await search("papeterie")).toEqual([doc]);
    expect(await search("ref-77")).toEqual([doc]);
    expect(await ids(people.accountant, `&link_type=claim&link_id=${claim.ticket}`)).toEqual([
      claim.id,
    ]);
    expect((await ids(people.accountant, `&link_type=customer&link_id=${co}`)).sort()).toEqual(
      [bill.id, payment, payout.id].sort(),
    );
    for (const kind of ["claim_file", "payment_proof", "cod_statement", "purchase_document"])
      expect((await ids(people.accountant, `&q=zzzz&match_kind=${kind}`)).length).toBeGreaterThan(
        0,
      );
  });

  it("DR31: paged across the new sources with no gap and no double", async () => {
    const at = (micro: number) => `2032-05-01T10:00:00.${String(micro).padStart(6, "0")}Z`;
    const co = await company("Societe Pages Neuves");
    const order = await orderOf();
    const claim = await claimFile(order.id, admin.id, { at: at(1) });
    const bill = await invoice({ companyId: co, at: at(2) });
    const payment = await paymentProof(bill.id, at(3));
    const payout = await codPayout(co, at(4));
    const doc = (await added(admin, "purchase_document")).id as string;
    await q("update core.documents set created_at = $2 where id = $1", [doc, at(5)]);
    const late = await claimFile(order.id, admin.id, { at: at(6) });
    const expected = [late.id, doc, payout.id, payment, bill.id, claim.id];
    for (const limit of [1, 2, 100]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const r: Res = await call(
          "GET",
          `/v1/documents?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`,
          people.accountant,
        );
        expect(r.statusCode).toBe(200);
        seen.push(...r.json().items.map((i: Json) => i.id));
        cursor = r.json().next_cursor;
        // the oldest of the six is read: the rest of the library is paged in "the list"
      } while (cursor && !seen.includes(claim.id));
      expect(new Set(seen).size, String(limit)).toBe(seen.length);
      expect(
        seen.filter((id) => expected.includes(id)),
        String(limit),
      ).toEqual(expected);
    }
  }, 60_000);
});
