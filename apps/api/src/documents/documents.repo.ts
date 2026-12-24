import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import type { Actor } from "../http/session.ts";

/** GES-02: the SQL of the documents library (0133). Every statement runs under the actor; errors are the service's to map. */

export type DocumentFilters = {
  kinds: string[] | null;
  q: string | null;
  matchKinds: string[] | null;
  linkType: string | null;
  linkId: string | null;
  after: { at: string; id: string } | null;
  limit: number;
};

export type DocumentRow = {
  source: string;
  id: string;
  kind: string;
  name: string;
  content_type: string;
  link_type: string;
  link_id: string;
  label: string;
  /** UTC with microseconds: the key of the cursor. */
  added_at: string;
  keep_months: number | null;
  expires_on: string | null;
  can_remove: boolean;
};

export type NewDocument = {
  kind: string;
  linkId: string;
  expiresOn: string | null;
  at: string;
  file: { key: string; type: string; size: number; sha256: string; name: string } | null;
};

/** PROVISIONAL: an invoice and a credit note are kept ten years (design of GES-02); nothing erases them. */
const INVOICE_KEEP_MONTHS = 120;

const columns = sql`d.source, d.id, d.kind, d.name, d.content_type, d.link_type, d.link_id, d.label,
  to_char(d.added_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as added_at, d.keep_months,
  to_char(d.expires_on, 'YYYY-MM-DD') as expires_on, d.can_remove`;

const textArray = (values: string[] | null): SQL =>
  values?.length
    ? sql`array[${sql.join(
        values.map((v) => sql`${v}`),
        sql`, `,
      )}]::text[]`
    : sql`null::text[]`;

/** The arguments of the three definers, in their order. */
const filterArgs = (f: DocumentFilters) => [
  textArray(f.kinds),
  sql`${f.q}::text`,
  textArray(f.matchKinds),
  sql`${f.linkType}::text`,
  sql`${f.linkId}::uuid`,
  sql`${f.after?.at ?? null}::timestamptz`,
  sql`${f.after?.id ?? null}::uuid`,
];

/**
 * The invoices and the issued credit notes: plain reads under the row security of 0063 and 0070, plus the role of the STORED account
 * (RV-19), which is the gate of the contract. Only the filters that were given are in the statement, so each one can use its index.
 * `undefined`: the filters leave nothing of this source.
 */
function billingArm(source: "invoice" | "credit_note", f: DocumentFilters): SQL | undefined {
  if (f.kinds && !f.kinds.includes(source)) return undefined;
  if (f.linkId && f.linkType !== "customer") return undefined;
  const note = source === "credit_note";
  const x = note ? sql.raw("n") : sql.raw("i");
  const from = note
    ? sql`gestion.credit_notes n join gestion.invoices i on i.id = n.invoice_id`
    : sql`gestion.invoices i`;
  const where: SQL[] = [
    sql`exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                  and a.role = any (core.document_readers(${source})))`,
  ];
  if (note) where.push(sql`n.status = 'issued'`);
  if (f.linkId)
    where.push(
      sql`(i.company_id = ${f.linkId}::uuid or (i.company_id is null and i.customer_id = ${f.linkId}::uuid))`,
    );
  if (f.after)
    where.push(sql`(${x}.issued_at, ${x}.id) < (${f.after.at}::timestamptz, ${f.after.id}::uuid)`);
  if (f.q && !f.matchKinds?.includes(source))
    where.push(
      sql`(position(lower(${f.q}::text) in lower(${x}.number || '.pdf')) > 0 or position(lower(${f.q}::text) in lower(i.buyer_name)) > 0)`,
    );
  return sql`
    select ${source}::text as source, ${x}.id, ${source}::text as kind, ${x}.number || '.pdf' as name, 'application/pdf'::text as content_type,
           'customer'::text as link_type, coalesce(i.company_id, i.customer_id) as link_id, i.buyer_name as label, ${x}.issued_at as added_at,
           ${INVOICE_KEEP_MONTHS}::integer as keep_months, null::date as expires_on, false as can_remove
      from ${from}
     where ${sql.join(where, sql` and `)}
     order by ${x}.issued_at desc, ${x}.id desc
     limit ${f.limit}`;
}

export class DocumentsRepo {
  constructor(private readonly db: Db) {}

  private run<T>(actor: Actor, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.withActor(actor, work);
  }

  private async rows<T>(tx: Tx, query: SQL): Promise<T[]> {
    return (await tx.execute(query)).rows as T[];
  }

  /** One union: each source keeps its own rule and gives at most `limit` rows after the cursor. */
  list(actor: Actor, f: DocumentFilters): Promise<DocumentRow[]> {
    const args = sql.join([...filterArgs(f), sql`${f.limit}::integer`], sql`, `);
    const arms = [
      billingArm("invoice", f),
      billingArm("credit_note", f),
      sql`select * from core.document_proofs(${args})`,
      sql`select * from core.document_papers(${args})`,
      sql`select * from core.document_uploads(${args})`,
    ].filter((arm) => arm !== undefined);
    return this.run(actor, async (tx) => {
      // Compiling the statement costs more than running it.
      await tx.execute(sql`set local jit = off`);
      return this.rows<DocumentRow>(
        tx,
        sql`select ${columns} from (${sql.join(
          arms.map((arm) => sql`(${arm})`),
          sql` union all `,
        )}) d
            order by d.added_at desc, d.id desc
            limit ${f.limit}`,
      );
    });
  }

  private one(tx: Tx, source: "proof" | "upload", id: string): Promise<DocumentRow | undefined> {
    const fn = source === "proof" ? sql`core.document_proofs` : sql`core.document_uploads`;
    return this.rows<DocumentRow>(
      tx,
      sql`select ${columns} from ${fn}(null, null, null, null, null, null, null, 1, ${id}::uuid) d`,
    ).then((r) => r[0]);
  }

  /** A proof image or an upload the actor reads, with the key of its object. */
  object(
    actor: Actor,
    source: "proof" | "upload",
    id: string,
  ): Promise<{ name: string; type: string; key: string } | undefined> {
    return this.run(actor, async (tx) => {
      const found = await this.one(tx, source, id);
      if (!found) return undefined;
      const key =
        source === "proof"
          ? sql`select o_key as key from core.photo_file(${id}::uuid)`
          : sql`select core.document_upload_key(${id}::uuid) as key`;
      const [row] = await this.rows<{ key: string | null }>(tx, key);
      return row?.key ? { name: found.name, type: found.content_type, key: row.key } : undefined;
    });
  }

  paperOf(
    actor: Actor,
    fileId: string,
  ): Promise<{ application_id: string; kind: string } | undefined> {
    return this.run(actor, (tx) =>
      this.rows<{ application_id: string; kind: string }>(
        tx,
        sql`select application_id, kind from core.document_paper_of(${fileId}::uuid)`,
      ).then((r) => r[0]),
    );
  }

  opened(actor: Actor, source: string, id: string): Promise<void> {
    return this.run(actor, async (tx) => {
      await tx.execute(sql`select core.document_opened(${source}, ${id}::uuid)`);
    });
  }

  private insert(tx: Tx, d: NewDocument): Promise<{ id: string | null }> {
    return this.rows<{ id: string | null }>(
      tx,
      sql`select core.create_document(${d.kind}, ${d.linkId}::uuid, ${d.expiresOn}::date, ${d.file?.key ?? null}, ${d.file?.type ?? null},
            ${d.file?.size ?? null}::integer, ${d.file?.sha256 ?? null}, ${d.file?.name ?? null}, ${d.at}::timestamptz) as id`,
    ).then((r) => r[0]!);
  }

  /** The dry run: every check of the write, and nothing written. */
  async check(actor: Actor, d: NewDocument): Promise<void> {
    await this.run(actor, (tx) => this.insert(tx, { ...d, file: null }));
  }

  create(actor: Actor, d: NewDocument): Promise<DocumentRow> {
    return this.run(actor, async (tx) => {
      const { id } = await this.insert(tx, d);
      return (await this.one(tx, "upload", id!))!;
    });
  }

  async remove(actor: Actor, id: string, at: string): Promise<void> {
    await this.run(actor, async (tx) => {
      await tx.execute(sql`select core.remove_document(${id}::uuid, ${at}::timestamptz)`);
    });
  }

  links(actor: Actor, kind: string, q: string): Promise<{ id: string; label: string }[]> {
    return this.run(actor, (tx) =>
      this.rows<{ id: string; label: string }>(
        tx,
        sql`select id, label from core.document_links(${kind}, ${q})`,
      ),
    );
  }
}
