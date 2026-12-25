import { createHash } from "node:crypto";
import type { components, paths } from "@fastgo/contract";
import {
  BANK_LIMITS,
  bankLineKey,
  bankRuns,
  isStorableTimestamp,
  parseDelimited,
  readBankLines,
  type BankColumns,
  type BankRead,
} from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// FIN-11 (YB2): the bank statements of the accountant. The rules (who may, what is known already, what matches) are the database's
// (migration 0176, definers under the invoice writer role); this service reads the file with @fastgo/domain and reduces its texts to
// the keys the database compares. No label, reference or customer name goes to a log or to the audit. The clock is the API's (RV-08).

type Schemas = components["schemas"];
export type BankStatementOut = Schemas["BankStatement"];
export type BankStatementImportedOut = Schemas["BankStatementImported"];
export type BankStatementListOut = Schemas["BankStatementList"];
export type BankImportIn = Schemas["BankStatementImportRequest"];
export type BankLineOut = Schemas["BankLine"];
export type BankLineListOut = Schemas["BankLineList"];
export type BankCandidateListOut = Schemas["BankCandidateList"];
export type BankLineQuery = Omit<
  NonNullable<paths["/v1/bank-lines"]["get"]["parameters"]["query"]>,
  "limit"
> & { limit: number };

export type BankEntry = {
  account: string;
  accountKey: string;
  fileName: string;
  sha256: string;
  columns: BankColumns;
  lines: (BankRead["lines"][number] & {
    key: string;
    label_runs: string;
    reference_runs: string;
  })[];
  skipped: BankRead["skipped"];
  at: Date;
};

export interface BankPort {
  import(actor: Actor, entry: BankEntry): Promise<BankStatementImportedOut>;
  /** false when there is no such statement. */
  remove(actor: Actor, id: string, at: Date): Promise<boolean>;
  /** `"badCursor"` when the cursor is not one this port gave. */
  statements(
    actor: Actor,
    q: { cursor?: string; limit: number },
  ): Promise<BankStatementListOut | "badCursor">;
  lines(actor: Actor, q: BankLineQuery): Promise<BankLineListOut | "badCursor">;
  /** null when the line does not exist, as the three writers below. */
  candidates(actor: Actor, id: string, q: string | null): Promise<BankCandidateListOut | null>;
  match(actor: Actor, id: string, payments: string[], at: Date): Promise<BankLineOut | null>;
  setAside(actor: Actor, id: string, reason: string, at: Date): Promise<BankLineOut | null>;
  reopen(actor: Actor, id: string, at: Date): Promise<BankLineOut | null>;
}

const refuse = (name: string, reason = "invalid"): ApiError =>
  new ApiError("VALIDATION_FAILED", [{ name, reason }]);
const found = <T>(value: T | null): T => {
  if (value === null) throw new ApiError("NOT_FOUND");
  return value;
};

/** One spelling of a name as it is shown: no control character or lone surrogate, spaces collapsed. */
const tidy = (text: string): string =>
  text
    .replace(/[\p{Cc}\p{Cs}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
/** How two account names are compared (R-D). */
const accountKey = (name: string): string => tidy(name).normalize("NFC").toLowerCase();
const tunisDay = (at: Date): string => at.toLocaleDateString("en-CA", { timeZone: "Africa/Tunis" });

/** The column fields of the body and the column each names. */
const namedColumns = (c: BankColumns): [string, number | null][] => [
  ["columns.date", c.date],
  ["columns.label", c.label],
  ["columns.reference", c.reference],
  ...(c.amount.kind === "split"
    ? ([
        ["columns.amount.debit", c.amount.debit],
        ["columns.amount.credit", c.amount.credit],
      ] as [string, number][])
    : ([["columns.amount.column", c.amount.column]] as [string, number][])),
  ...(c.amount.kind === "direction"
    ? ([["columns.amount.direction", c.amount.direction]] as [string, number][])
    : []),
];

export class BankService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: BankPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async import(actor: Actor, body: BankImportIn): Promise<BankStatementImportedOut> {
    const account = tidy(body.account);
    if (account === "") throw refuse("account", "required");
    const fileName = tidy(body.file_name);
    if (fileName === "") throw refuse("file_name", "required");
    const columns = body.columns as BankColumns;
    const rows = parseDelimited(body.content, columns.delimiter);
    if (rows.length === 0) throw refuse("file", "empty");
    const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
    const outside = namedColumns(columns).filter(([, at]) => at !== null && at >= width);
    if (outside.length > 0)
      throw new ApiError(
        "VALIDATION_FAILED",
        outside.map(([name]) => ({ name, reason: "invalid" })),
      );
    const at = this.now();
    const read = readBankLines(body.content, columns, tunisDay(at));
    if (read.lines.length + read.skipped.length > BANK_LIMITS.rows)
      throw refuse("file", "tooManyLines");
    if (read.lines.length === 0) throw refuse("file", "empty");
    return this.d.port.import(actor, {
      account,
      accountKey: accountKey(account),
      fileName,
      sha256: createHash("sha256").update(body.content, "utf8").digest("hex"),
      columns,
      lines: read.lines.map((l) => ({
        ...l,
        key: bankLineKey(l.label, l.reference),
        label_runs: bankRuns(l.label).join(" "),
        reference_runs: bankRuns(l.reference ?? "").join(" "),
      })),
      skipped: read.skipped,
      at,
    });
  }

  async remove(actor: Actor, id: string): Promise<void> {
    if (!(await this.d.port.remove(actor, id, this.now()))) throw new ApiError("NOT_FOUND");
  }

  async statements(
    actor: Actor,
    q: { cursor?: string; limit: number },
  ): Promise<BankStatementListOut> {
    const page = await this.d.port.statements(actor, q);
    if (page === "badCursor") throw refuse("cursor");
    return page;
  }

  async lines(actor: Actor, q: BankLineQuery): Promise<BankLineListOut> {
    for (const name of ["from", "to"] as const)
      if (q[name] !== undefined && !isStorableTimestamp(`${q[name]}T00:00:00Z`)) throw refuse(name);
    if (q.account?.includes("\0")) throw refuse("account");
    const page = await this.d.port.lines(actor, {
      ...q,
      ...(q.account === undefined ? {} : { account: accountKey(q.account) }),
    });
    if (page === "badCursor") throw refuse("cursor");
    return page;
  }

  async candidates(actor: Actor, id: string, q?: string): Promise<BankCandidateListOut> {
    if (q?.includes("\0")) throw refuse("q");
    return found(await this.d.port.candidates(actor, id, q?.trim() || null));
  }

  async match(actor: Actor, id: string, payments: string[]): Promise<BankLineOut> {
    return found(await this.d.port.match(actor, id, payments, this.now()));
  }

  async setAside(actor: Actor, id: string, reason: string): Promise<BankLineOut> {
    const text = reason.replace(/[\p{Cc}\p{Cs}]/gu, " ").trim();
    if (text === "") throw refuse("reason", "required");
    return found(await this.d.port.setAside(actor, id, text, this.now()));
  }

  async reopen(actor: Actor, id: string): Promise<BankLineOut> {
    return found(await this.d.port.reopen(actor, id, this.now()));
  }
}
