import { randomUUID } from "node:crypto";
import {
  GenericContainer,
  Network,
  Wait,
  type StartedNetwork,
  type StartedTestContainer,
} from "testcontainers";
import pg from "pg";
import { Passwords } from "../auth/password.ts";
import type { Redis } from "../auth/redis.ts";
import { migrate } from "../db/migrate.ts";

/** Passwords of the throw-away test database only. */
const PASSWORDS = {
  fastgo_migrator: "migrator-test",
  fastgo_app: "app-test",
  fastgo_readonly: "readonly-test",
  fastgo_worker: "worker-test",
} as const;

export type TestDb = {
  host: string;
  port: number;
  /** Connection strings, one per login. `super` bypasses RLS: use it to seed, never to assert. */
  url: (login: "postgres" | keyof typeof PASSWORDS) => string;
  superClient: pg.Client;
  network: StartedNetwork;
  container: StartedTestContainer;
  stop: () => Promise<void>;
};

/**
 * Starts PostGIS, then does what `infra/servers` does on a real host (roles, extension), then runs
 * the migrations as `fastgo_migrator`. The migrations themselves create no role and no password.
 */
export async function startTestDb(opts: { migrationsDir?: string } = {}): Promise<TestDb> {
  const network = await new Network().start();
  const container = await new GenericContainer("postgis/postgis:17-3.5")
    .withNetwork(network)
    .withNetworkAliases("pg")
    .withEnvironment({ POSTGRES_PASSWORD: "test", POSTGRES_DB: "fastgo" })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  const host = container.getHost();
  const port = container.getMappedPort(5432);
  const url = (login: "postgres" | keyof typeof PASSWORDS) =>
    `postgres://${login}:${login === "postgres" ? "test" : PASSWORDS[login]}@${host}:${port}/fastgo`;

  const superClient = new pg.Client({ connectionString: url("postgres") });
  await superClient.connect();
  for (const [role, password] of Object.entries(PASSWORDS)) {
    await superClient.query(`create role ${role} login password '${password}'`);
  }
  await superClient.query("create role fastgo_public_reader nologin");
  // Needed to hand the definer functions to that role (migration 0005); infra/servers does the same.
  // SET only: the migrator does not inherit the rights of the role.
  await superClient.query(
    "grant fastgo_public_reader to fastgo_migrator with inherit false, set true",
  );
  // Migration 0011 hands the order-history definers to this role (GH-22); same line in infra/servers/db-setup.sql.
  await superClient.query("create role fastgo_order_writer nologin");
  await superClient.query(
    "grant fastgo_order_writer to fastgo_migrator with inherit false, set true",
  );
  // Migration 0013 (GH-25) hands the second-factor definers to this role; the same lines are in infra/servers/db-setup.sql.
  await superClient.query("create role fastgo_staff_auth nologin");
  await superClient.query(
    "grant fastgo_staff_auth to fastgo_migrator with inherit false, set true",
  );
  // Migration 0016 (GH-23) hands close_account to this role; the same lines are in infra/servers/db-setup.sql.
  await superClient.query("create role fastgo_account_eraser nologin");
  await superClient.query(
    "grant fastgo_account_eraser to fastgo_migrator with inherit false, set true",
  );
  // Migration 0031 (GH-24) hands the claim definers (create, reply, reopen) to this role; the same lines are in infra/servers/db-setup.sql.
  await superClient.query("create role fastgo_claim_writer nologin");
  await superClient.query(
    "grant fastgo_claim_writer to fastgo_migrator with inherit false, set true",
  );
  // Migration 0022 (GH-205 DA1) hands the driver definers (remove, touch, enrol) to this role; the same lines are in infra/servers/db-setup.sql.
  await superClient.query("create role fastgo_driver_writer nologin");
  await superClient.query(
    "grant fastgo_driver_writer to fastgo_migrator with inherit false, set true",
  );
  // Migration 0034 (GH-181) hands the light-account definers (order_phone_account, light_account_for_order, claim_light_account,
  // guest_order_owner) to this role; the same lines are in infra/servers/db-setup.sql.
  await superClient.query("create role fastgo_account_writer nologin");
  await superClient.query(
    "grant fastgo_account_writer to fastgo_migrator with inherit false, set true",
  );
  // Migration 0035 (GH-234, C3) hands the cash definers (collection, handover, count, confirm, resolve, reconcile) to this role; the same
  // lines are in infra/servers/db-setup.sql.
  await superClient.query("create role fastgo_cash_writer nologin");
  await superClient.query(
    "grant fastgo_cash_writer to fastgo_migrator with inherit false, set true",
  );
  // Migration 0063 (INV1, FIN-01) hands the invoice issuer to this role; the same lines are in infra/servers/db-setup.sql.
  await superClient.query("create role fastgo_invoice_writer nologin");
  await superClient.query(
    "grant fastgo_invoice_writer to fastgo_migrator with inherit false, set true",
  );
  // The postgis image already creates the extension in POSTGRES_DB; a real host does it in the infra script.
  await superClient.query("create extension if not exists postgis");
  // Migration 0039 (GH-221): trigram indexes for the staff search by name; the same line is in infra/servers/db-setup.sql.
  await superClient.query("create extension if not exists pg_trgm");
  await superClient.query("grant create on database fastgo to fastgo_migrator");
  await superClient.query("grant create on schema public to fastgo_migrator");
  await superClient.query(
    "grant usage on schema public to fastgo_app, fastgo_readonly, fastgo_worker",
  );

  await migrate(url("fastgo_migrator"), opts.migrationsDir);

  return {
    host,
    port,
    url,
    superClient,
    network,
    container,
    stop: async () => {
      await superClient.end().catch(() => undefined);
      await container.stop();
      await network.stop();
    },
  };
}

/**
 * Asserts that `work` fails and that the PostgreSQL error matches `pattern`. Drizzle wraps the driver
 * error ("Failed query: ...") and keeps the real message in `cause`, so every message of the chain is
 * searched. It fails when `work` succeeds (RV-12: the check can fail).
 */
export async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  let failure: unknown;
  try {
    await work;
  } catch (error) {
    failure = error;
  }
  if (failure === undefined)
    throw new Error(`Expected a database error matching ${pattern}, but the statement succeeded`);
  const messages: string[] = [];
  for (let e: unknown = failure; e instanceof Error; e = e.cause) messages.push(e.message);
  if (!messages.some((m) => pattern.test(m))) {
    throw new Error(`Expected a database error matching ${pattern}, got: ${messages.join(" <- ")}`);
  }
}

/** PgBouncer in transaction mode with ONE server connection, in front of the test database. */
export async function startPgBouncer(
  db: TestDb,
): Promise<{ url: string; stop: () => Promise<void> }> {
  const bouncer = await new GenericContainer("edoburu/pgbouncer:v1.24.1-p1")
    .withNetwork(db.network)
    .withEnvironment({
      DB_HOST: "pg",
      DB_PORT: "5432",
      DB_NAME: "fastgo",
      DB_USER: "fastgo_app",
      DB_PASSWORD: PASSWORDS.fastgo_app,
      POOL_MODE: "transaction",
      DEFAULT_POOL_SIZE: "1",
      MAX_CLIENT_CONN: "50",
      AUTH_TYPE: "scram-sha-256",
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
  return {
    url: `postgres://fastgo_app:${PASSWORDS.fastgo_app}@${bouncer.getHost()}:${bouncer.getMappedPort(5432)}/fastgo`,
    stop: async () => {
      await bouncer.stop();
    },
  };
}

/** A quote for an order seeded by hand: 0107 refuses an order that names a quote which does not exist. */
export async function seedQuote(db: TestDb): Promise<string> {
  const r = await db.superClient.query(
    `insert into core.quotes (id, departure_key_hash, arrival_key_hash, service_code, parcel_type, parcels, packaging, fragile,
       departure_zone_id, arrival_zone_id, departure_pinned, arrival_pinned, lines, total_millimes, price_list_valid_from, quoted_at, expires_at)
     select gen_random_uuid(), 'a', 'b', 'standard', 'small', '[]', false, false, id, id, true, true, '[]', 0, now(), now(),
       now() + interval '15 minutes' from core.zones limit 1 returning id`,
  );
  return r.rows[0].id as string;
}

/** Two merchants, each with a company and an address, seeded as superuser. */
export async function seedMerchants(db: TestDb) {
  const ids = {
    userA: randomUUID(),
    userB: randomUUID(),
    companyA: randomUUID(),
    companyB: randomUUID(),
    addressA: randomUUID(),
    addressB: randomUUID(),
  };
  const q = (text: string, values: unknown[]) => db.superClient.query(text, values);
  await q(
    `insert into core.accounts (id, kind, role, full_name, phone_e164) values
       ($1, 'merchant', 'merchant', 'Marchand Test A', '+21620000001'),
       ($2, 'merchant', 'merchant', 'Marchand Test B', '+21620000002')`,
    [ids.userA, ids.userB],
  );
  await q(
    `insert into core.companies (id, legal_name) values ($1, 'Boutique Test A'), ($2, 'Boutique Test B')`,
    [ids.companyA, ids.companyB],
  );
  await q(
    `insert into core.addresses (id, owner_company_id, line) values ($1, $2, 'Rue Test A'), ($3, $4, 'Rue Test B')`,
    [ids.addressA, ids.companyA, ids.addressB, ids.companyB],
  );
  return ids;
}

/** A throw-away Redis for the sessions, codes and counters of the auth module. */
export async function startRedis(): Promise<{ url: string; stop: () => Promise<void> }> {
  const container = await new GenericContainer("redis:7")
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
    .start();
  return {
    url: `redis://${container.getHost()}:${container.getMappedPort(6379)}`,
    stop: async () => {
      await container.stop();
    },
  };
}

/** SEC1 (R102): as if the minute between two SMS codes of a number had passed, for the tests that send several to one phone. */
export async function nextCodeMinute(redis: Redis): Promise<void> {
  const keys = await redis.keys("pcm:*");
  if (keys.length > 0) await redis.del(keys);
}

/** The keys of the throw-away S3 store only (the fake pair of infra/compose/.env.example). */
const S3_KEYS = { accessKey: "fakeaccesskey", secretKey: "fakesecretkey-change-me" } as const;

/**
 * GH-27: a throw-away S3-compatible store, the image and command of infra/compose (SeaweedFS 4.54, `server -s3`), with the bucket
 * made. It checks the keys (a wrong pair is refused), as on a host.
 */
export async function startS3(): Promise<{
  config: {
    endpoint: string;
    bucket: string;
    accessKey: string;
    secretKey: string;
    region: string;
  };
  stop: () => Promise<void>;
}> {
  const container = await new GenericContainer(
    "chrislusf/seaweedfs@sha256:4b42c212543a0acd4c0e675215ecdcaf62a186ef98def76c7e12701871222d15",
  )
    .withCommand(["server", "-dir=/data", "-s3", "-s3.port=8333", "-ip.bind=0.0.0.0"])
    .withEnvironment({
      AWS_ACCESS_KEY_ID: S3_KEYS.accessKey,
      AWS_SECRET_ACCESS_KEY: S3_KEYS.secretKey,
    })
    .withExposedPorts(8333)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
  const config = {
    endpoint: `http://${container.getHost()}:${container.getMappedPort(8333)}`,
    bucket: "gofast-files-test",
    ...S3_KEYS,
    region: "us-east-1",
  };
  const { S3Client, CreateBucketCommand } = await import("@aws-sdk/client-s3");
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true,
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
  });
  // The port opens before the filer is ready: try for up to 60 s.
  for (let i = 0; ; i += 1) {
    try {
      await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
      break;
    } catch (error) {
      if ((error as { name?: string }).name === "BucketAlreadyOwnedByYou") break;
      if (i >= 120) throw error;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  client.destroy();
  return {
    config,
    stop: async () => {
      await container.stop();
    },
  };
}

/**
 * GH-205: turn on the staging-only switch of the driver enrolment definers (`fastgo.staging_enrol`, a database setting set by hand on
 * staging) for a test database. `on = false` takes it away again.
 */
export async function stagingEnrol(
  superClient: { query(text: string): Promise<unknown> },
  on = true,
): Promise<void> {
  const r = (await superClient.query("select current_database() as d")) as {
    rows: { d: string }[];
  };
  const name = r.rows[0]!.d.replace(/"/g, '""');
  await superClient.query(
    on
      ? `alter database "${name}" set fastgo.staging_enrol = on`
      : `alter database "${name}" reset fastgo.staging_enrol`,
  );
}

/** SEC4 (R105): gives an account written by SQL a password, and the body with which it closes. */
export async function closingPassword(
  superClient: { query(text: string, values: unknown[]): Promise<unknown> },
  accountId: string,
): Promise<{ password: string }> {
  const password = "closing battery staple";
  await superClient.query("update core.accounts set password_hash = $2 where id = $1", [
    accountId,
    await new Passwords().hash(password),
  ]);
  return { password };
}
