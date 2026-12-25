import { expect } from "vitest";

/** RV-18: where a text still sits, over every text, varchar and jsonb column of core and gestion. `rows` must read past RLS. */
export async function identityScan(
  rows: (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>,
): Promise<(needle: string) => Promise<string[]>> {
  const columns = await rows(
    `select c.table_schema as s, c.table_name as t, c.column_name as c from information_schema.columns c
       join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
      where c.table_schema in ('core', 'gestion') and c.data_type in ('text', 'character varying', 'jsonb')`,
  );
  expect(columns.length).toBeGreaterThan(40);
  return async (needle) => {
    const found: string[] = [];
    for (const { s, t, c } of columns) {
      const n = (
        await rows(`select count(*)::int as n from ${s}.${t} where ${c}::text ilike $1`, [
          `%${needle}%`,
        ])
      )[0]!.n as number;
      if (n > 0) found.push(`${s}.${t}.${c}`);
    }
    return found;
  };
}
