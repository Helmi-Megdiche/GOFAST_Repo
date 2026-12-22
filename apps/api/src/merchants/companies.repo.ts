import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import type {
  CompaniesPort,
  CompanyListOut,
  CompanyListQuery,
  CompanyOut,
} from "./companies.service.ts";
import { nameCursorOf, readNameCursor } from "./name-cursor.ts";

type Raw = Record<string, unknown>;

const COLUMNS = sql`id, legal_name, tax_number, status, created_at`;

const company = (r: Raw): CompanyOut => ({
  id: r.id as string,
  legal_name: r.legal_name as string,
  tax_number: (r.tax_number as string | null) ?? null,
  status: r.status as CompanyOut["status"],
  created_at: new Date(r.created_at as string).toISOString(),
});

/** MER9: reads of `core.companies` under the actor (policy `companies_select`, 0001); no definer. */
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
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(sql`select ${COLUMNS} from core.companies where id = ${id}::uuid`)
      ).rows[0] as Raw | undefined;
      return found ? company(found) : null;
    });
  }
}
