/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { account } from "./cash-seed.ts";
import type { CodMerchant } from "./cod-seed.ts";
import type { TestDb } from "./harness.ts";

// The rows behind the indicator tests (indicators.int.test.ts, indicators-breakdown.int.test.ts). Written as the owner, so the real triggers
// (R601) write the invoices and the draft lines. Fake data only.

export type Person = { account: string; address: string; recipient: string };
export type Order = { id: string; codParcel?: string };

/** The getters are read at call time: the database and Redis exist only after `beforeAll`. */
export function indicatorSeed(deps: {
  db: () => TestDb;
  redis: () => Redis;
  /** Who issues the credit notes. */
  accountant: () => string;
}) {
  const { db, redis, accountant } = deps;
  const q = (text: string, values: unknown[] = []) => db().superClient.query(text, values);
  const one = async (text: string, values: unknown[] = []) =>
    (await q(text, values)).rows[0] as Record<string, any>;
  let seq = 0;

  async function signIn(role: string): Promise<{ id: string; cookie: string }> {
    const id = await account(db(), role);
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
    if (role === "merchant")
      await q(
        `with c as (insert into core.companies (legal_name) values ('Societe Fictive') returning id)
         insert into core.company_members (company_id, account_id, role) select c.id, $1, 'admin' from c`,
        [id],
      );
    const staff = role !== "individual" && role !== "merchant";
    return { id, cookie: await new SessionStore(redis()).create(id, staff, v as string, driver) };
  }

  async function individual(): Promise<Person> {
    const id = await account(db(), "individual");
    const address = (
      await one(
        "insert into core.addresses (owner_account_id, line) values ($1, 'Rue Test') returning id",
        [id],
      )
    ).id as string;
    const recipient = (
      await one(
        "insert into core.recipients (owner_account_id, name, phone_e164) values ($1, 'Destinataire', '+21620000077') returning id",
        [id],
      )
    ).id as string;
    return { account: id, address, recipient };
  }

  /** An order with one parcel (and a second with `codMillimes`, set at order time): paid in cash by a person, or on account by a company. */
  async function order(
    owner: Person | CodMerchant,
    createdAt: string,
    base = 1000,
    vat: number | null = null,
    codMillimes = 0,
  ): Promise<Order> {
    seq += 1;
    const company = "company" in owner;
    const lines = [
      { kind: "base", millimes: base },
      { kind: "vat", millimes: vat },
      { kind: "stamp", millimes: null },
    ];
    const id = (
      await one(
        `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
                                  total_millimes, lines, null_lines, pickup_address_id, recipient_id, created_at)
         values ($1, $2, $3, $4, 'standard', $5, 'sender', $6, $7::jsonb, $8, $9, $10, $11) returning id`,
        [
          `FG-I${String(seq).padStart(3, "0")}-0000`,
          company ? null : owner.account,
          company ? owner.company : null,
          company ? owner.member : owner.account,
          company ? "account" : "cashPickup",
          base + (vat ?? 0),
          JSON.stringify(lines),
          vat === null ? ["vat", "stamp"] : ["stamp"],
          owner.address,
          owner.recipient,
          createdAt,
        ],
      )
    ).id as string;
    await q(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes)
       values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, 0)`,
      [id],
    );
    if (codMillimes === 0) return { id };
    const { id: codParcel } = await one(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes, barcode)
       values ($1, 'small', 800, 'codeOrAgentPhoneWithSignatureAndPhoto', 2, $2, $3) returning id`,
      [id, codMillimes, `PIND${seq}`],
    );
    return { id, codParcel: codParcel as string };
  }

  /** Ends the order at `at`; the deferred trigger of R601 runs at COMMIT. */
  async function end(o: Order, at: string, status = "delivered", cancelFee: number | null = null) {
    await q("alter table core.orders disable trigger orders_touch");
    try {
      await q(
        `update core.orders set status = $2, ended_at = $3::timestamptz,
           cancel_fee = case when $2 <> 'canceled' then null when $4::bigint is null then 'none' else 'applies' end,
           cancel_fee_millimes = $4::bigint, canceled_at = case when $2 = 'canceled' then $3::timestamptz end
         where id = $1`,
        [o.id, status, at, cancelFee],
      );
    } finally {
      await q("alter table core.orders enable trigger orders_touch");
    }
  }

  const invoiceOf = async (o: Order): Promise<string> =>
    (await one("select id from gestion.invoices where source_order_id = $1", [o.id])).id as string;

  /** A credit note taken as far as `status`, with fixed times; `ticket` is the claim it answers. */
  async function creditNote(
    invoice: string,
    total: number,
    status: "proposed" | "approved" | "issued",
    at: string,
    ticket: string | null = null,
  ) {
    const [by, approver, issuer] = [
      await account(db(), "customer_service"),
      await account(db(), "operations"),
      accountant(),
    ];
    const { id } = await one(
      `insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at, ticket_id)
       values ($1, $2, 'motif', $3, $4, $5) returning id`,
      [invoice, total, by, at, ticket],
    );
    if (status === "proposed") return;
    await q(
      "update gestion.credit_notes set status = 'approved', approved_by = $2, approved_at = $3 where id = $1",
      [id, approver, at],
    );
    if (status === "approved") return;
    seq += 1;
    await q(
      "update gestion.credit_notes set status = 'issued', issued_by = $2, issued_at = $3, number = $4 where id = $1",
      [id, issuer, at, `AV-2026-${String(seq).padStart(7, "0")}`],
    );
  }

  return { q, one, signIn, individual, order, end, invoiceOf, creditNote };
}
