import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { expectDbError, startTestDb, type TestDb } from "./harness.ts";

// #181 (CMD-03, R101): the three definers of a light account (0019). A light account is an active `individual` with no password and
// no Google id. Test first; each test names the mutation that makes it fail (RV-12).

let db: TestDb;
let app: Db;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];
let n = 0;
const phone = () => `+2162400${String(1000 + ++n)}`;
const AT = "2026-12-09T10:00:00Z";
const kind = async (p: string) =>
  (
    (await app.withNoActor((tx) => tx.execute(sql`select core.order_phone_account(${p}) as k`)))
      .rows[0] as { k: string }
  ).k;
const lightFor = async (p: string, name = "Invité Test") =>
  (
    (
      await app.withNoActor((tx) =>
        tx.execute(
          sql`select id from core.light_account_for_order(${p}, ${name}, 'fr', ${AT}::timestamptz)`,
        ),
      )
    ).rows[0] as { id: string }
  ).id;
const claim = async (p: string, email: string | null = null) =>
  (
    (
      await app.withNoActor((tx) =>
        tx.execute(
          sql`select core.claim_light_account(${p}, 'Client Complet', ${email}, 'hash-x', 'ar', ${AT}::timestamptz) as id`,
        ),
      )
    ).rows[0] as { id: string | null }
  ).id;

async function full(
  p: string,
  extra: {
    hash?: string | null;
    google?: string | null;
    role?: string;
    kind?: string;
    status?: string;
  } = {},
) {
  const id = randomUUID();
  await q(
    `insert into core.accounts (id, kind, role, full_name, phone_e164, phone_verified_at, password_hash, google_sub, status)
     values ($1, $2, $3, 'Personne Test', $4, now(), $5, $6, $7)`,
    [
      id,
      extra.kind ?? "customer",
      extra.role ?? "individual",
      p,
      extra.hash === undefined ? "hash" : extra.hash,
      extra.google ?? null,
      extra.status ?? "active",
    ],
  );
  return id;
}

beforeAll(async () => {
  db = await startTestDb();
  app = new Db(db.url("fastgo_app"), 4);
}, 180_000);
afterAll(async () => {
  await app.close();
  await db.stop();
});

describe("#181 core.order_phone_account: none, light or full, nothing else", () => {
  it("a phone with no account is none; a created light account is light", async () => {
    const p = phone();
    expect(await kind(p)).toBe("none");
    await lightFor(p);
    expect(await kind(p)).toBe("light");
  });

  it("a password, a Google id, a merchant or a driver is full (mutation: test only the hash)", async () => {
    const cases: Array<Parameters<typeof full>[1]> = [
      {},
      { hash: null, google: "g-1" },
      { hash: null, role: "merchant", kind: "merchant" },
      { hash: null, role: "driver", kind: "staff" },
    ];
    for (const c of cases) {
      const p = phone();
      await full(p, c);
      expect(await kind(p), JSON.stringify(c)).toBe("full");
    }
  });
});

describe("#181 core.light_account_for_order", () => {
  it("creates an active individual, phone verified at the given time, no password, no Google id, no e-mail", async () => {
    const p = phone();
    const id = await lightFor(p, "Sami Invité");
    expect(
      await one(
        `select role, kind, status, full_name, phone_verified_at, password_hash, google_sub, email, locale from core.accounts where id = $1`,
        [id],
      ),
    ).toEqual({
      role: "individual",
      kind: "customer",
      status: "active",
      full_name: "Sami Invité",
      phone_verified_at: new Date(AT),
      password_hash: null,
      google_sub: null,
      email: null,
      locale: "fr",
    });
  });

  it("the same phone again gives the same account, no second row (mutation: always insert)", async () => {
    const p = phone();
    const a = await lightFor(p);
    expect(await lightFor(p, "Autre Nom")).toBe(a);
    expect(
      (await one(`select count(*)::int as c from core.accounts where phone_e164 = $1`, [p])).c,
    ).toBe(1);
  });

  it("a phone with a full account is refused (constraint accounts_phone_full) and changes nothing", async () => {
    const p = phone();
    const id = await full(p);
    await expectDbError(lightFor(p), /accountExists/);
    const err = await lightFor(p).catch((e: unknown) => e as { cause?: { constraint?: string } });
    expect((err as { cause?: { constraint?: string } }).cause?.constraint).toBe(
      "accounts_phone_full",
    );
    expect(
      (await one(`select password_hash from core.accounts where id = $1`, [id])).password_hash,
    ).toBe("hash");
  });

  it("two calls racing on one new phone give one account (mutation: no retry after the unique violation)", async () => {
    const p = phone();
    const [a, b] = await Promise.all([lightFor(p), lightFor(p)]);
    expect(a).toBe(b);
  });

  it("the app cannot insert an account itself: only the definer does (RLS, no INSERT policy)", async () => {
    await expectDbError(
      app.withNoActor((tx) =>
        tx.execute(
          sql`insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'X', ${phone()})`,
        ),
      ),
      /permission denied|row-level security/,
    );
  });
});

describe("#181 core.claim_light_account (sign-up with the phone of a light account)", () => {
  it("sets the password, name, e-mail and locale, keeps the id, and ends the old sessions", async () => {
    const p = phone();
    const id = await lightFor(p);
    const before = (await one(`select sessions_valid_from from core.accounts where id = $1`, [id]))
      .sessions_valid_from as Date;
    expect(await claim(p, `c${n}@example.test`)).toBe(id);
    const row = await one(
      `select password_hash, full_name, email, locale, sessions_valid_from from core.accounts where id = $1`,
      [id],
    );
    expect(row).toMatchObject({
      password_hash: "hash-x",
      full_name: "Client Complet",
      email: `c${n}@example.test`,
      locale: "ar",
    });
    expect((row.sessions_valid_from as Date).getTime()).toBeGreaterThan(before.getTime());
    expect(await kind(p)).toBe("full");
  });

  it("does nothing on a full account or an unknown phone (null), so sign-up keeps answering phoneTaken there", async () => {
    const p = phone();
    const id = await full(p);
    expect(await claim(p)).toBeNull();
    expect(
      await one(`select password_hash, full_name from core.accounts where id = $1`, [id]),
    ).toEqual({ password_hash: "hash", full_name: "Personne Test" });
    expect(await claim(phone())).toBeNull();
  });
});
