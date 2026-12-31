import { createHash } from "node:crypto";
import type { components } from "@fastgo/contract";
import { checkOrderSlots } from "@fastgo/domain";
import { sniffType } from "../../files/sniff.ts";
import { ApiError, type FieldError } from "../../http/errors.ts";
import { canonical } from "../../http/idempotency.ts";
import type { Upload } from "../../http/multipart.ts";
import type { Actor } from "../../http/session.ts";
import type { Pin } from "../../me/me.repo.ts";
import type { OrderCreate, OrdersService } from "../../orders/orders.service.ts";
import { PROVISIONAL } from "../../provisional.ts";
import { storedText } from "../../text/stored.ts";
import type {
  AnnouncedFees,
  AppliedSurchargeOut,
  PricingService,
} from "../../pricing/pricing.service.ts";
import { type CompanyOrder, priceCompanyOrder } from "../company-order.ts";
import { balanceOf, type CreditFacts } from "../credit.service.ts";
import { parseCsv } from "./csv.ts";
import { columnsOf, type LineValue, readLine, zoneIndex } from "./lines.ts";
import { type Row, SheetError } from "./sheet.ts";
import { parseXlsx } from "./xlsx.ts";

export type ImportOut = components["schemas"]["OrderImport"];
export type ImportLineOut = components["schemas"]["OrderImportLine"];
/** The text fields, as the guard leaves them. */
export type ImportFields = Omit<components["schemas"]["OrderImportInput"], "file">;

export type Sender = {
  active: boolean;
  /** BOR8: staff suspended the company. */
  suspended: boolean;
  /** The account's phone, null while it is not verified. */
  phone: string | null;
  companyName: string;
};
export type ImportsPort = {
  sender(actor: Actor): Promise<Sender | null>;
  /** CMD-02: `pickupPin` (pickup-pin.ts). */
  pickupPin(
    actor: Actor,
    from: { text: string; landmark: string; zoneId: string },
  ): Promise<Pin | null>;
  /** R211: the facts of `core.credit_balance` for the merchant's own company; null when it has none to read. */
  credit(actor: Actor, at: Date): Promise<CreditFacts | null>;
  /**
   * The surcharges kept by an order of an earlier call of this import (`core.orders.surcharges`), one whose pickup slot still starts at
   * `pickupStart`; null when there is none.
   */
  surchargesOfOrders(
    actor: Actor,
    orderIds: string[],
    pickupStart: string,
  ): Promise<AppliedSurchargeOut[] | null>;
  /**
   * PRO-02: for each recipient asked, the tracking number of an order of the company like it (phone, delivery address text, COD), not
   * canceled and created after `since`; null for none. `except`: the orders of this import.
   */
  alreadyOrdered(
    actor: Actor,
    recipients: { phone: string; address: string; codMillimes: number }[],
    since: Date,
    except: string[],
  ): Promise<(string | null)[]>;
  /** R504, R505: the later fees kept by an order of an earlier call of this import (`core.orders`); null when there is none. */
  feesOfOrders(actor: Actor, orderIds: string[]): Promise<AnnouncedFees | null>;
  record(
    actor: Actor,
    report: {
      id: string;
      fileName: string;
      dryRun: boolean;
      at: Date;
      lines: ImportLineOut[];
      surcharges: AppliedSurchargeOut[];
      fees: AnnouncedFees;
    },
  ): Promise<void>;
  read(actor: Actor, id: string): Promise<ImportOut | null>;
};

type Deps = {
  port: ImportsPort;
  /** Review S2: the per-user cap of imports (absent in unit tests that do not test it). */
  limit?: (actor: Actor) => Promise<{ allowed: boolean; retryAfterMs: number }>;
  orders: Pick<OrdersService, "check" | "create" | "findCreated">;
  pricing: Pick<PricingService, "quote" | "listServices" | "surchargesFor" | "announcedFees">;
  now?: () => Date;
};

const fileError = (reason: string) => new ApiError("VALIDATION_FAILED", [{ name: "file", reason }]);
/** OLE2: the old .xls (and .doc). */
const OLE2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);

/** The rows of the file, told apart by its first bytes (not by its name), or the 400 of the contract. */
export function rowsOf(uploads: Upload[]): { upload: Upload; rows: Row[] } {
  const upload = uploads[0];
  if (!upload) throw fileError("required");
  if (upload.size > PROVISIONAL.importMaxBytes) throw fileError("tooLarge");
  const { bytes } = upload;
  const zip = bytes.subarray(0, 4).toString("latin1") === "PK\x03\x04";
  if (!zip && (sniffType(bytes) !== null || bytes.subarray(0, 4).equals(OLE2)))
    throw fileError("invalidType");
  try {
    const rows = (zip ? parseXlsx : parseCsv)(bytes, PROVISIONAL.importMaxLines);
    if (!rows.some((r) => r.line > 1)) throw fileError("empty");
    return { upload, rows };
  } catch (error) {
    if (!(error instanceof SheetError)) throw error;
    if (error.reason === "tooManyLines")
      throw new ApiError("VALIDATION_FAILED", [
        {
          name: "file",
          reason: error.reason,
          details: { max: PROVISIONAL.importMaxLines },
        } as FieldError,
      ]);
    throw fileError(error.reason);
  }
}

/** The column of the file that a refused field of the quote or of the order comes from; `order` for the whole order. */
function columnOf(field: string): string {
  if (field.startsWith("parcel.cod_millimes")) return "cod_tnd";
  if (/^(parcel\.)?parcels(\.|$)/.test(field)) return "weight_kg";
  if (field === "recipient.name") return "name";
  if (field === "recipient.phone") return "phone";
  if (field === "recipient.instructions") return "instructions";
  if (field.startsWith("recipient.address")) return "address";
  if (field === "arrival") return "city";
  if (field === "parcel.content") return "content";
  return "order";
}

/**
 * A refusal of one line (the 400 and 422 that the quote and the order answer about their body) as its errors. Anything else
 * (a busy database, a failure, a closed account) is the failure of the whole call and is thrown again.
 */
function lineErrors(error: unknown): FieldError[] {
  // #733: past the orders of the day, the other lines are refused; the orders already created stay.
  if (error instanceof ApiError && error.code === "TOO_MANY_ATTEMPTS")
    return [{ name: "order", reason: "dailyLimit" }];
  if (
    !(error instanceof ApiError) ||
    (error.code !== "RULE_REFUSED" && error.code !== "VALIDATION_FAILED")
  )
    throw error;
  return error.fields.map((f) => ({ name: columnOf(f.name), reason: f.reason }));
}

/** One id for one call: the same key with the same content gives it again, so no line is ever created twice (R202). */
function importIdOf(scope: string, fields: ImportFields, sha256: string): string {
  const h = createHash("sha256")
    .update(canonical([scope, fields, sha256]))
    .digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** A cell as the report keeps it: what the database can hold, cut to 300 characters. */
const kept = (cell: string, max = 300): string | null => storedText(cell, max) || null;

/** Refusals of the whole file, said on the lines that it leaves without an order. */
const ofOrder = (fields: FieldError[]): FieldError[] =>
  fields.map((f) => ({ name: "order", reason: f.reason }));

type Line = {
  out: ImportLineOut;
  /** Set while the line still has its order to create. */
  body?: OrderCreate;
  /** PRO-02: what the line is compared with for `already_ordered`. */
  like?: { phone: string; address: string; codMillimes: number };
  /** R504, R505: the fees of the quote `body` is bound to, which its order will keep. */
  fees?: AnnouncedFees;
};

const FEES = ["retry_fee_millimes", "return_fee_millimes", "travel_fee_millimes"] as const;

/**
 * MER5 (PRO-02, T08, EX08): the order import of a merchant. THE ORDER OF THE ANSWERS: the replay of the key (the guard),
 * the 400 of the text fields (the guard), then here the 400 of the file, of its columns and of the pickup text, then the 422
 * of the shared fields; all before any line is looked at. Then every line is checked and priced by the code of `createQuote`
 * and `createOrder` (never a copy of their rules), the total the merchant accepted is compared, and only then orders are
 * created, one by one. A call that dies part way is taken up again by the same key and file: a line already created is found
 * by its own scope.
 */
export class OrderImportsService {
  private readonly now: () => Date;
  constructor(private readonly d: Deps) {
    this.now = d.now ?? (() => new Date());
  }

  async get(actor: Actor, id: string): Promise<ImportOut> {
    const report = await this.d.port.read(actor, id);
    if (!report) throw new ApiError("NOT_FOUND");
    return report;
  }

  async create(
    actor: Actor,
    fields: ImportFields,
    uploads: Upload[],
    scope: string,
  ): Promise<ImportOut> {
    // Review S2: counted first, before the lines are read; a replay of the same key is answered before this (the interceptor).
    if (this.d.limit) {
      const r = await this.d.limit(actor);
      if (!r.allowed)
        throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
    }
    const { upload, rows } = rowsOf(uploads);
    const header = rows[0]!.line === 1 ? rows[0]!.cells : [];
    const columns = columnsOf(header);
    const landmark = fields.pickup_landmark ?? "";
    const nul = (
      [
        ["pickup_address", fields.pickup_address],
        ["pickup_landmark", landmark],
      ] as const
    ).filter(([, v]) => v.includes("\u0000"));
    if (nul.length > 0)
      throw new ApiError(
        "VALIDATION_FAILED",
        nul.map(([name]) => ({ name, reason: "invalid" })),
      );

    const at = this.now();
    const sender = await this.d.port.sender(actor);
    if (!sender?.active) throw new ApiError("ACCESS_DENIED");
    const { zones } = await this.d.pricing.listServices();
    const slot = { start_at: fields.pickup_start_at, end_at: fields.pickup_end_at };
    const refused: FieldError[] = [];
    if (!zones.some((z) => z.id === fields.pickup_zone_id))
      refused.push({ name: "pickup_zone_id", reason: "outOfZone" });
    if (
      checkOrderSlots(
        { serviceCode: fields.service, serviceSlot: null, pickupSlot: slot },
        at.getTime(),
      ).length > 0
    )
      refused.push({ name: "pickup_start_at", reason: "slotInvalid" });
    // R104, R211: the balance is read once; what is left of the limit is counted down line by line below.
    let available: number | null = null;
    if (fields.payment_mode === "account") {
      const facts = await this.d.port.credit(actor, at);
      const balance = facts && balanceOf(actor.accountId, facts);
      available = balance?.available_millimes ?? null;
      if (available === null) refused.push({ name: "payment_mode", reason: "contractRequired" });
      else if (balance!.overdue_invoices > 0)
        refused.push({ name: "payment_mode", reason: "invoiceOverdue" });
    }
    if (!sender.phone) refused.push({ name: "account", reason: "phoneNotVerified" });
    // BOR8: the whole file of a suspended company, dry run too.
    if (sender.suspended) refused.push({ name: "account", reason: "accountSuspended" });

    const dryRun = fields.dry_run === "true";
    const id = importIdOf(scope, fields, upload.sha256);
    const scopeOfLine = (line: number) => `import:${id}:${line}`;
    // R202, GH-438: a call whose report is recorded has ended: run again (its answer was lost), it gives that report and writes nothing,
    // even where a refused line could pass now. Past the life of a key the same file is a new import.
    if (!dryRun) {
      const stored = await this.d.port.read(actor, id);
      const life = PROVISIONAL.idempotencyHours * 3_600_000;
      if (stored && at.getTime() - Date.parse(stored.created_at) < life) return stored;
    }
    // R202: an earlier call with this key may have created orders and never answered. Then the answer is always the report,
    // never a refusal of the whole file, which would tell the merchant that nothing was created.
    const earlier = new Map<number, Parameters<typeof created>[1]>();
    if (!dryRun)
      for (const row of rows) {
        if (row.line === 1) continue;
        const order = await this.d.orders.findCreated(actor, scopeOfLine(row.line));
        if (order) earlier.set(row.line, order);
      }
    if (refused.length > 0 && earlier.size === 0) throw new ApiError("RULE_REFUSED", refused);
    const byName = zoneIndex(zones);
    const cell = (row: Row, column: "name" | "city") => kept(row.cells[columns[column]!] ?? "");

    // R205, R207: the surcharges of this run, the same for every line of the file, the night by the one pickup slot of the form. A retry
    // that finds orders already made keeps what they paid, whatever is in force now.
    const made = [...earlier.values()].map((order) => order.id);
    const surcharges =
      (made.length > 0
        ? await this.d.port.surchargesOfOrders(actor, made, fields.pickup_start_at)
        : null) ?? (await this.d.pricing.surchargesFor(fields.pickup_start_at));
    // R504, R505: the fees the report announces, kept the same way by a retry.
    const fees =
      (made.length > 0 ? await this.d.port.feesOfOrders(actor, made) : null) ??
      (await this.d.pricing.announcedFees());

    const pickupPin = await this.d.port.pickupPin(actor, {
      text: fields.pickup_address,
      landmark,
      zoneId: fields.pickup_zone_id,
    });
    // Every line is checked and priced first: nothing is created before the total is compared.
    const lines: Line[] = [];
    // The prices of the valid lines so far (an order already created is in the balance read above, not here).
    let counted = 0;
    // SEC3: the valid lines so far, in all and by phone: they count before a later line, in a dry run too.
    const ahead = { orders: 0, phones: new Map<string, number>() };
    for (const row of rows) {
      if (row.line === 1) continue;
      const out: ImportLineOut = {
        line: row.line,
        status: "refused",
        recipient_name: cell(row, "name"),
        city: cell(row, "city"),
        price_millimes: null,
        order_id: null,
        tracking_number: null,
        errors: [],
        already_ordered: null,
      };
      const done = earlier.get(row.line);
      if (done) {
        lines.push({ out: created(out, done) });
        continue;
      }
      const { value, errors } = readLine(row.cells, columns, byName);
      if (!value) {
        lines.push({ out: { ...out, errors } });
        continue;
      }
      if (refused.length > 0) {
        lines.push({ out: { ...out, errors: ofOrder(refused) } });
        continue;
      }
      try {
        const pickup = {
          text: fields.pickup_address,
          landmark,
          zoneId: fields.pickup_zone_id,
          slot,
          pin: pickupPin,
        };
        const priced = await this.price(actor, value, fields, sender, pickup, surcharges);
        const { body } = priced;
        const toRecipient = ahead.phones.get(value.phone) ?? 0;
        await this.d.orders.check(actor, body, { ahead: { orders: ahead.orders, toRecipient } });
        // R211: a line that would pass what is left is refused; a later, cheaper line may still fit.
        if (available !== null && counted + body.accepted_total_millimes > available) {
          lines.push({
            out: { ...out, errors: [{ name: "order", reason: "creditLimitExceeded" }] },
          });
          continue;
        }
        counted += body.accepted_total_millimes;
        ahead.orders += 1;
        ahead.phones.set(value.phone, toRecipient + 1);
        lines.push({
          out: { ...out, status: "valid", price_millimes: body.accepted_total_millimes },
          body,
          fees: priced.fees,
          like: { phone: value.phone, address: value.address, codMillimes: value.codMillimes },
        });
      } catch (error) {
        lines.push({ out: { ...out, errors: lineErrors(error) } });
      }
    }

    // PRO-02: a warning only, read before anything of this file is created.
    const priced = lines.filter((l) => l.like);
    const known = await this.d.port.alreadyOrdered(
      actor,
      priced.map((l) => l.like!),
      new Date(at.getTime() - PROVISIONAL.importDuplicateHours * 3_600_000),
      made,
    );
    priced.forEach((l, i) => (l.out = { ...l.out, already_ordered: known[i] ?? null }));

    if (!dryRun) {
      const total = lines.reduce((sum, l) => sum + (l.out.price_millimes ?? 0), 0);
      // RV-05: every amount that is no longer the one the merchant saw, together.
      const changed: FieldError[] = [];
      if (fields.accepted_total_millimes !== undefined && fields.accepted_total_millimes !== total)
        changed.push({ name: "accepted_total_millimes", reason: "quoteChanged" });
      for (const fee of FEES) {
        const accepted = fields[`accepted_${fee}`];
        // A quote that carries another fee: a setting was approved while the file was being priced.
        if (
          (accepted !== undefined && accepted !== fees[fee]) ||
          lines.some((l) => l.body && l.fees![fee] !== fees[fee])
        )
          changed.push({ name: `accepted_${fee}`, reason: "quoteChanged" });
      }
      if (changed.length > 0) {
        if (earlier.size === 0) throw new ApiError("RULE_REFUSED", changed);
        for (const line of lines) {
          if (!line.body) continue;
          line.out = {
            ...line.out,
            status: "refused",
            price_millimes: null,
            already_ordered: null,
            errors: [{ name: "order", reason: "quoteChanged" }],
          };
          delete line.body;
        }
      }
      for (const line of lines) {
        if (!line.body) continue;
        try {
          const order = await this.d.orders.create(actor, line.body, {
            scope: scopeOfLine(line.out.line),
            // CLX1 PROVISIONAL: no confirmation e-mail per line of a file.
            confirmationEmail: false,
          });
          line.out = created(line.out, order);
        } catch (error) {
          line.out = {
            ...line.out,
            status: "refused",
            price_millimes: null,
            already_ordered: null,
            errors: lineErrors(error),
          };
        }
      }
    }

    await this.d.port.record(actor, {
      id,
      fileName: kept(upload.name ?? "", 255) ?? "import",
      dryRun,
      at,
      lines: lines.map((l) => l.out),
      surcharges,
      fees,
    });
    // What was stored is what `getOrderImport` will answer.
    return this.get(actor, id);
  }

  /** The quote of one line: the body `createOrder` would get for it, and the fees the quote carries. */
  private price(
    actor: Actor,
    v: LineValue,
    fields: ImportFields,
    sender: Sender,
    pickup: CompanyOrder["pickup"],
    surcharges: AppliedSurchargeOut[],
  ): Promise<{ body: OrderCreate; fees: AnnouncedFees }> {
    return priceCompanyOrder(
      this.d.pricing,
      actor,
      { companyName: sender.companyName, phone: sender.phone! },
      {
        service: fields.service,
        parcelType: fields.parcel_type,
        paymentMode: fields.payment_mode,
        fragile: false,
        pickup,
        recipient: {
          name: v.name,
          phone: v.phone,
          text: v.address,
          landmark: v.landmark,
          zoneId: v.zoneId,
          instructions: v.instructions,
        },
        parcels: [{ weightG: v.weightG, codMillimes: v.codMillimes }],
        content: v.content,
      },
      surcharges,
    );
  }
}

const created = (
  out: ImportLineOut,
  order: { id: string; tracking_number: string; total_millimes: number | null },
): ImportLineOut => ({
  ...out,
  status: "created",
  price_millimes: order.total_millimes,
  order_id: order.id,
  tracking_number: order.tracking_number,
});
