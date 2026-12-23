import { describe, expect, it } from "vitest";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { ClaimAttachmentsService } from "./attachments.service.ts";
import { ClaimsRepo } from "./claims.repo.ts";
import { StaffClaimsRepo } from "./staff-claims.repo.ts";

const actor: Actor = { userId: "u1", accountId: "u1", role: "individual" };
const AT = new Date(Date.UTC(2026, 11, 10, 9, 0));

/** A database that answers every transaction with a Postgres 42501, wrapped as the driver wraps it. */
const failing = (message: string) => {
  const error = new Error("Failed query", {
    cause: Object.assign(new Error(message), { code: "42501" }),
  });
  const db = { withActor: () => Promise.reject(error) } as unknown as Db;
  return { db, error };
};

const calls: [string, (db: Db) => Promise<unknown>][] = [
  [
    "ClaimsRepo.create",
    (db) =>
      new ClaimsRepo(db).create(
        actor,
        { orderCode: "FG-AAAA-BBBB", category: "damage", body: "x", files: [] },
        AT,
      ),
  ],
  [
    "ClaimAttachmentsService.create",
    (db) =>
      new ClaimAttachmentsService({
        db,
        files: {} as never,
        scanner: {} as never,
        ceiling: {} as never,
      }).create(actor, [
        {
          name: "a.pdf",
          size: 8,
          bytes: Buffer.from("%PDF-1.4"),
          sha256: "0".repeat(64),
        } as never,
      ]),
  ],
  ["StaffClaimsRepo.assignees", (db) => new StaffClaimsRepo(db).assignees(actor)],
];
const thrown = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

describe.each(calls)("ESP-06 GH-239: 42501 from %s", (_name, call) => {
  it("a definer's own refusal ('forbidden...') is 403 ACCESS_DENIED", async () => {
    for (const message of ["forbidden", "forbidden: a colleague has this claim"]) {
      const e = await thrown(call(failing(message).db));
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).code).toBe("ACCESS_DENIED");
    }
  });

  it.each([
    "permission denied for function create_claim",
    'new row violates row-level security policy for table "tickets"',
  ])("Postgres' own (%s) goes through as it is, to a 500", async (message) => {
    const { db, error } = failing(message);
    expect(await thrown(call(db))).toBe(error);
  });
});
