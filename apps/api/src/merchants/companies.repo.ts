import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type {
  CompaniesPort,
  CompanyListOut,
  CompanyListQuery,
  CompanyOut,
} from "./companies.service.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import { type CompanyIdentityIn, setCompanyIdentity } from "./company-identity.ts";
import { nameCursorOf, readNameCursor } from "./name-cursor.ts";

type Raw = Record<string, unknown>;

const COLUMNS = sql`id, legal_name, tax_number, status, created_at,
  (select a.line from core.addresses a where a.id = billing_address_id) as billing_address`;

const company = (r: Raw): CompanyOut => ({
  id: r.id as string,
  legal_name: r.legal_name as string,
  tax_number: (r.tax_number as string | null) ?? null,
  billing_address: (r.billing_address as string | null) ?? null,
  status: r.status as CompanyOut["status"],
  created_at: new Date(r.created_at as string).toISOString(),
});

const read = async (tx: Tx, id: string): Promise<CompanyOut | null> => {
  const found = (
    await tx.execute(sql`select ${COLUMNS} from core.companies where id = ${id}::uuid`)
  ).rows[0] as Raw | undefined;
  return found ? company(found) : null;
};

/** MER9: reads of `core.companies` under the actor (policy `companies_select`, 0001). WA2: the one write is the definer of 0198. */
export class CompaniesRepo implements CompaniesPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, q: CompanyListQuery): Promise<CompanyListOut | "badCursor"> {
    const conds: SQL[] = [sql`true`];
    if (q.status) conds.push(sql`status = ${q.status}`);
    if (q.search)
      conds.push(
        sql`(legal_name ilike ${q.search.name} or tax_number ilike ${q.search.taxNumber})`,
      );
    if (q.cursor) {
      const after = readNameCursor(q.cursor);
      if (!after) return "badCursor";
      conds.push(sql`(legal_name, id) > (${after[0]}, ${after[1]}::uuid)`);
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${COLUMNS} from core.companies where ${sql.join(conds, sql` and `)}
              order by legal_name, id limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const items = found.slice(0, q.limit).map(company);
      const last = items[items.length - 1];
      return {
        items,
        next_cursor: found.length > q.limit && last ? nameCursorOf(last.legal_name, last.id) : null,
      };
    });
  }

  get(actor: Actor, id: string): Promise<CompanyOut | null> {
    return this.db.withActor(actor, (tx) => read(tx, id));
  }

  async setIdentity(
    actor: Actor,
    id: string,
    body: CompanyIdentityIn,
    at: Date,
  ): Promise<CompanyOut> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        await setCompanyIdentity(tx, id, body, at);
        return (await read(tx, id))!;
      });
    } catch (error) {
      if (pgCode(error) === "55000" && pgHint(error) === "closed")
        throw new ApiError("STATE_CONFLICT", [{ name: "id", reason: "closed" }]);
      throw definerErrorOf(error) ?? error;
    }
  }
}
