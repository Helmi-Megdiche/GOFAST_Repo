import { randomUUID } from "node:crypto";

/**
 * ADM2: price grids for the integration tests, written as the owner connection. A grid never changes and is never deleted, so a test adds a
 * newer one (a copy of the general grid with some rows changed) and removes it with the triggers off.
 */
type Query = (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export type GridRow = {
  service: "express" | "standard" | "scheduled";
  millimes: number | null;
  packaging?: boolean;
  zone?: string | null;
};

const staff = async (q: Query, role: string) =>
  (
    await q(
      "insert into core.accounts (kind, role, full_name) values ('staff', $1, $2) returning id",
      [role, `Grille ${randomUUID().slice(0, 8)}`],
    )
  ).rows[0]!.id as string;

/** An approved grid from `validFrom` (an SQL timestamp or a Date; default: now), for a contract or general. Returns its id. */
export async function addPriceList(
  q: Query,
  rows: GridRow[],
  /** `copyOf`: the grid the other rows come from; default: the general grid at `validFrom`. */
  opts: {
    validFrom?: string | Date;
    contractId?: string | null;
    copyOf?: string;
    /** The distance amount of the grid; default: none (the platform setting). */
    distanceMillimes?: number;
  } = {},
): Promise<string> {
  const from = opts.validFrom ?? new Date();
  const contract = opts.contractId ?? null;
  const author = await staff(q, "operations");
  const approver = await staff(q, "management");
  const id = (
    await q(
      `insert into core.price_lists (contract_id, version, effective_on, created_by, distance_millimes)
         select $1::uuid, coalesce(max(version), 0) + 1, ($2::timestamptz at time zone 'Africa/Tunis')::date, $3::uuid, $4::bigint
           from core.price_lists where contract_id is not distinct from $1::uuid returning id`,
      [contract, from, author, opts.distanceMillimes ?? null],
    )
  ).rows[0]!.id as string;
  for (const r of rows)
    await q(
      "insert into core.prices (price_list_id, service_code, with_packaging, zone_id, millimes) values ($1, $2, $3, $4, $5)",
      [id, r.service, r.packaging ?? false, r.zone ?? null, r.millimes],
    );
  // The other rows: those of the general grid at that instant.
  await q(
    `insert into core.prices (price_list_id, service_code, with_packaging, zone_id, millimes)
       select $1, p.service_code, p.with_packaging, p.zone_id, p.millimes from core.prices p
        where p.price_list_id = coalesce($3::uuid, core.price_scope_current(null, $2::timestamptz))
          and not exists (select 1 from core.prices n where n.price_list_id = $1 and n.service_code = p.service_code
                             and n.with_packaging = p.with_packaging and n.zone_id is not distinct from p.zone_id)`,
    [id, from, opts.copyOf ?? null],
  );
  await q(
    "update core.price_lists set status = 'approved', valid_from = $2::timestamptz, approved_at = $2::timestamptz, approved_by = $3 where id = $1",
    [id, from, approver],
  );
  return id;
}

/** Removes grids a test added (the owner, with the guards off for one transaction). */
export async function removePriceLists(q: Query, ids: string[]): Promise<void> {
  await q("begin");
  await q("set local session_replication_role = replica");
  await q("delete from core.prices where price_list_id = any($1::uuid[])", [ids]);
  await q("delete from core.price_lists where id = any($1::uuid[])", [ids]);
  await q("commit");
}
