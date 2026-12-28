import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";

/**
 * ZA9, T56: a database upgraded from an older main ends up the same as a new one: tables, functions, owners, grants, row-level security,
 * roles, and the rows the migrations write. They can differ: `R__access.sql` runs FIRST on a new database and LAST on an upgraded one, so a
 * versioned migration that replaces one of its functions wins on the first and loses on the second.
 *
 * Every database here is set up as on a host: `infra/servers/db-setup.sql` run by the superuser, the migrations by `fastgo_migrator`. An
 * upgraded one runs the two files as they were on the older main, then today's. On a host the operator runs only the new statements of
 * db-setup.sql, by hand (infra/servers/README.md): a forgotten one is not seen here. Needs the git history (CI: `fetch-depth: 0`).
 */
const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const MIGRATIONS = "apps/api/migrations";
const ACCESS = `${MIGRATIONS}/R__access.sql`;
const SETUP = "infra/servers/db-setup.sql";
const LOGINS = ["fastgo_migrator", "fastgo_app", "fastgo_readonly", "fastgo_worker"] as const;
const PASSWORD = "upgrade-test"; // of the throw-away databases of this file only

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();

const gitFile = (sha: string, path: string) =>
  execFileSync("git", ["show", `${sha}:${path}`], {
    cwd: REPO,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

/** The older mains to upgrade from: the one before this change, and the last one with each older text of R__access.sql. */
function olderMains(): { name: string; sha: string }[] {
  if (git("rev-parse", "--is-shallow-repository") === "true")
    throw new Error("This test needs the git history: git fetch --unshallow (CI: fetch-depth: 0).");
  const head = git("rev-parse", "HEAD");
  const base = git("merge-base", "HEAD", "origin/main");
  const previous = base === head ? git("rev-parse", "HEAD^1") : base;
  const changes = git("log", "--first-parent", "-m", "--format=%H", previous, "--", ACCESS)
    .split("\n")
    .slice(0, -1); // the last line is the commit that created the file
  return [
    { name: "the previous main", sha: previous },
    ...changes.map((sha) => ({
      name: `the main before ${sha.slice(0, 8)} changed R__access.sql`,
      sha: git("rev-parse", `${sha}^1`),
    })),
  ];
}

/** What the connected login may do, whichever way it got the right (grant, PUBLIC, ownership, membership). */
const EFFECTIVE_RIGHTS = `
  with relation as (
    select c.oid, c.relkind, format('%I.%I', n.nspname, c.relname) as name
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('core', 'gestion') and c.relkind in ('r', 'p', 'v', 'm', 'S'))
  select format('%s on %s', p, name) as line from relation,
         unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
   where relkind <> 'S' and has_table_privilege(oid, p)
  union all
  select format('%s on %s.%I', p, name, a.attname) from relation join pg_attribute a on a.attrelid = oid,
         unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) p
   where relkind <> 'S' and a.attnum > 0 and not a.attisdropped and has_column_privilege(oid, a.attnum, p)
  union all
  select format('%s on sequence %s', p, name) from relation, unnest(array['USAGE', 'SELECT', 'UPDATE']) p
   where relkind = 'S' and has_sequence_privilege(oid, p)
  union all
  select format('EXECUTE %s', f.oid::regprocedure) from pg_proc f join pg_namespace n on n.oid = f.pronamespace
   where n.nspname in ('core', 'gestion') and has_function_privilege(f.oid, 'EXECUTE')
  order by 1`;

const maskIdsAndTimes = (line: string) =>
  line
    .replace(/"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}"/g, '"<id>"')
    .replace(/"\d{4}-\d\d-\d\dT[\d:.]+\+00:00"/g, '"<time>"');

/**
 * The lines one side has and the other has not, and whether the order alone differs (the columns of a table). The order of the grants is only
 * the order they were given in: four mains of 14 and 15 Dec 2026 differ by that, and by nothing else.
 */
function differences(fresh: string[], upgraded: string[]): string[] {
  const count = (lines: string[]) => {
    const seen = new Map<string, number>();
    for (const l of lines) seen.set(l, (seen.get(l) ?? 0) + 1);
    return seen;
  };
  const [a, b] = [count(fresh), count(upgraded)];
  const found = [
    ...[...a].filter(([l, n]) => n > (b.get(l) ?? 0)).map(([l]) => `only in a new one: ${l}`),
    ...[...b].filter(([l, n]) => n > (a.get(l) ?? 0)).map(([l]) => `only in the upgraded: ${l}`),
  ];
  const ordered = (lines: string[]) => lines.filter((l) => !/^(GRANT|REVOKE) /.test(l));
  const [x, y] = [ordered(fresh), ordered(upgraded)];
  const moved = x.findIndex((l, i) => l !== y[i]);
  if (found.length === 0 && moved >= 0) found.push(`same lines, other order from: ${x[moved]}`);
  return found.map((l) => l.slice(0, 300));
}

class Database {
  private constructor(private readonly container: StartedTestContainer) {}

  static async start(): Promise<Database> {
    return new Database(
      await new GenericContainer("postgis/postgis:17-3.5")
        .withEnvironment({ POSTGRES_PASSWORD: PASSWORD, POSTGRES_DB: "fastgo" })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start(),
    );
  }

  url(login: string): string {
    return `postgres://${login}:${PASSWORD}@${this.container.getHost()}:${this.container.getMappedPort(5432)}/fastgo`;
  }

  private async exec(...command: string[]): Promise<string> {
    const r = await this.container.exec(command);
    if (r.exitCode !== 0) throw new Error(`${command[0]} failed: ${r.stderr.slice(-2000)}`);
    return r.stdout;
  }

  /** The whole db-setup.sql (safe to run again), then the migrations. */
  async install(setupSql: string, migrationsDir: string): Promise<void> {
    await this.container.copyContentToContainer([{ content: setupSql, target: "/tmp/setup.sql" }]);
    const passwords = ["migrator", "app", "readonly", "worker", "pgbouncer"].flatMap((name) => [
      "-v",
      `pw_${name}=${PASSWORD}`,
    ]);
    await this.exec(
      ...["psql", "-q", "-U", "postgres", "-d", "fastgo", ...passwords, "-f", "/tmp/setup.sql"],
    );
    await migrate(this.url("fastgo_migrator"), migrationsDir);
  }

  async query<T extends pg.QueryResultRow>(login: string, sql: string): Promise<T[]> {
    const client = new pg.Client({ connectionString: this.url(login) });
    await client.connect();
    try {
      return (await client.query<T>(sql)).rows;
    } finally {
      await client.end();
    }
  }

  /** Everything PostgreSQL knows of the schema, the roles, what each login may really do, and the rows, one line each. */
  async describe(): Promise<string[]> {
    const schema = await this.exec(
      "pg_dump",
      "-U",
      "postgres",
      "--create",
      "--schema-only",
      "fastgo",
    );
    const roles = await this.exec(
      ...["pg_dumpall", "-U", "postgres", "--roles-only", "--no-role-passwords"],
    );
    // pg_dump writes a random word on these two lines.
    const dumped = `${schema}\n${roles}`
      .split("\n")
      .filter((l) => l && !/^\\(un)?restrict /.test(l));
    const rights: string[] = [];
    for (const login of LOGINS) {
      const rows = await this.query<{ line: string }>(login, EFFECTIVE_RIGHTS);
      rights.push(...rows.map((r) => `${login} may ${r.line}`));
    }
    return [...dumped, ...rights, ...(await this.rows())];
  }

  /** The rows the migrations write. Ids and times are different in every database: only their presence counts. */
  private async rows(): Promise<string[]> {
    const tables = await this.query<{ name: string }>(
      "postgres",
      `select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname in ('core', 'gestion') order by 1`,
    );
    const lines: string[] = [];
    for (const { name } of tables) {
      const found = await this.query<{ line: string }>(
        "postgres",
        `select to_jsonb(t)::text as line from ${name} t`,
      );
      lines.push(...found.map((r) => `${name} ${maskIdsAndTimes(r.line)}`).sort());
    }
    return lines;
  }

  stop(): Promise<unknown> {
    return this.container.stop();
  }
}

const today = readFileSync(join(REPO, SETUP), "utf8");
const work = mkdtempSync(join(tmpdir(), "fastgo-upgrade-"));
const started: Database[] = [];
let fresh: string[];

async function start(): Promise<Database> {
  const db = await Database.start();
  started.push(db);
  return db;
}

/** The migrations folder as it was on that main. */
function migrationsOf(sha: string): string {
  const dir = join(work, sha);
  mkdirSync(dir, { recursive: true });
  for (const path of git("ls-tree", "-r", "--name-only", sha, "--", MIGRATIONS).split("\n")) {
    if (!path.endsWith(".sql")) continue;
    writeFileSync(join(dir, path.slice(MIGRATIONS.length + 1)), gitFile(sha, path));
  }
  return dir;
}

beforeAll(async () => {
  const db = await start();
  await db.install(today, MIGRATIONS_DIR);
  fresh = await db.describe();
});

afterAll(async () => {
  await Promise.all(started.map((db) => db.stop()));
  rmSync(work, { recursive: true, force: true });
});

describe("a database upgraded from an older main is the same as a new one", () => {
  it.each(olderMains())("T56: from $name", async ({ sha }) => {
    const db = await start();
    await db.install(gitFile(sha, SETUP), migrationsOf(sha));
    await db.install(today, MIGRATIONS_DIR);
    expect(differences(fresh, await db.describe())).toEqual([]);
  });

  it("T56: the comparison sees a grant, a policy, a function, a column, a role, a database setting and a row that differ", async () => {
    const db = await start();
    await db.install(today, MIGRATIONS_DIR);
    expect(differences(fresh, await db.describe())).toEqual([]);
    const changes = {
      "grant delete on core.orders to fastgo_app": "fastgo_app may DELETE on core.orders",
      "grant update (action) on gestion.audit_events to fastgo_worker":
        "fastgo_worker may UPDATE on gestion.audit_events.action",
      "alter table core.orders no force row level security":
        "only in a new one: ALTER TABLE ONLY core.orders FORCE ROW LEVEL SECURITY;",
      "create policy extra on core.orders using (true)": "CREATE POLICY extra ON core.orders",
      "alter function core.app_role() volatile":
        "only in the upgraded:     LANGUAGE sql PARALLEL SAFE",
      "alter table core.zones add column extra text": "only in the upgraded:     extra text",
      "grant create on database fastgo to fastgo_app":
        "GRANT CREATE ON DATABASE fastgo TO fastgo_app",
      "alter database fastgo set row_security = off": "ALTER DATABASE fastgo SET row_security",
      "alter role fastgo_app bypassrls": "ALTER ROLE fastgo_app WITH",
      "update core.pricing_settings set return_fee_millimes = 1":
        "only in the upgraded: core.pricing_settings {",
    };
    for (const change of Object.keys(changes)) await db.query("postgres", change);
    const found = differences(fresh, await db.describe()).join("\n");
    for (const sign of Object.values(changes)) expect(found).toContain(sign);
  });
});
