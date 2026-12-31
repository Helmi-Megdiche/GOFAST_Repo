import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { type MePort, MeService, type SessionsPort } from "./me.service.ts";

// GH-122: the order of the checks of the address book and the saved recipients, with a fake database. The real one is in
// me-addresses.int.test.ts. RV-08: `pnpm test` runs this suite a second time with the date 40 days ahead; the clock is injected.

const actor: Actor = { accountId: "acc", userId: "acc", role: "individual" };
const AT = new Date("2026-12-01T10:00:00.000Z");
const ID = "11111111-1111-4111-8111-111111111111";

const port = (over: Partial<Record<keyof MePort, unknown>> = {}) => {
  const p = {
    readAccount: vi.fn(async () => ({ status: "active" })),
    listAddresses: vi.fn(async () => []),
    createAddress: vi.fn(
      async (_a: Actor, v: { label: string; text: string; landmark: string }) => ({ id: ID, ...v }),
    ),
    updateAddress: vi.fn(
      async (_a: Actor, id: string, v: { label: string; text: string; landmark: string }) => ({
        id,
        ...v,
      }),
    ),
    archiveAddress: vi.fn(async () => true),
    listRecipients: vi.fn(async () => []),
    createRecipient: vi.fn(async (_a: Actor, v: Record<string, string>) => ({
      id: ID,
      address: v.address,
      ...v,
    })),
    updateRecipient: vi.fn(async (_a: Actor, id: string, v: Record<string, string>) => ({
      id,
      address: v.address,
      ...v,
    })),
    archiveRecipient: vi.fn(async () => true),
    closeAccount: vi.fn(async () => "closed"),
    balance: vi.fn(async () => ({ returnBalanceMillimes: 0, amountDueMillimes: 0 })),
    ...over,
  };
  return {
    p: p as unknown as Record<keyof MePort, ReturnType<typeof vi.fn>>,
    service: new MeService({ port: p as unknown as MePort, now: () => AT }),
  };
};
const fieldsOf = async (promise: Promise<unknown>) => {
  const e = (await promise.catch((x) => x)) as ApiError;
  expect(e).toBeInstanceOf(ApiError);
  return [e.code, e.fields];
};

describe("GH-122 RV-22: addresses are checked before the database", () => {
  it("a blank label or text (spaces only) is 400 VALIDATION_FAILED with the field, and nothing is written", async () => {
    const { p, service } = port();
    expect(await fieldsOf(service.createAddress(actor, { label: "   ", text: "Rue A" }))).toEqual([
      "VALIDATION_FAILED",
      [{ name: "label", reason: "minLength" }],
    ]);
    expect(
      await fieldsOf(service.createAddress(actor, { label: "Maison", text: "\t \n" })),
    ).toEqual(["VALIDATION_FAILED", [{ name: "text", reason: "minLength" }]]);
    expect(await fieldsOf(service.updateAddress(actor, ID, { label: " ", text: " " }))).toEqual([
      "VALIDATION_FAILED",
      [
        { name: "label", reason: "minLength" },
        { name: "text", reason: "minLength" },
      ],
    ]);
    expect(p.createAddress).not.toHaveBeenCalled();
    expect(p.updateAddress).not.toHaveBeenCalled();
    expect(p.readAccount).not.toHaveBeenCalled();
  });

  it("stores the trimmed text, and an omitted landmark as an empty string", async () => {
    const { p, service } = port();
    await service.createAddress(actor, {
      label: " Maison ",
      text: " 12 Rue A ",
      landmark: undefined,
    });
    expect(p.createAddress).toHaveBeenCalledWith(
      actor,
      { label: "Maison", text: "12 Rue A", landmark: "" },
      AT,
    );
  });
});

describe("GH-122 RV-22: a NUL character is refused before the database (22021 would be a 500)", () => {
  const NUL = "a\u0000b";
  it("names each text field of an address or a recipient that holds one, with the reason `invalid`, and nothing is written", async () => {
    const { p, service } = port();
    expect(
      await fieldsOf(service.createAddress(actor, { label: NUL, text: "Rue A", landmark: NUL })),
    ).toEqual([
      "VALIDATION_FAILED",
      [
        { name: "label", reason: "invalid" },
        { name: "landmark", reason: "invalid" },
      ],
    ]);
    expect(await fieldsOf(service.updateAddress(actor, ID, { label: "L", text: NUL }))).toEqual([
      "VALIDATION_FAILED",
      [{ name: "text", reason: "invalid" }],
    ]);
    const r = { name: "N", phone: "+21620000001", address: "A", landmark: "" };
    expect(
      await fieldsOf(
        service.createRecipient(actor, { ...r, name: NUL, address: NUL, landmark: NUL }),
      ),
    ).toEqual([
      "VALIDATION_FAILED",
      [
        { name: "name", reason: "invalid" },
        { name: "address", reason: "invalid" },
        { name: "landmark", reason: "invalid" },
      ],
    ]);
    expect(await fieldsOf(service.updateRecipient(actor, ID, { ...r, landmark: NUL }))).toEqual([
      "VALIDATION_FAILED",
      [{ name: "landmark", reason: "invalid" }],
    ]);
    for (const m of [
      "createAddress",
      "updateAddress",
      "createRecipient",
      "updateRecipient",
      "readAccount",
    ] as const)
      expect(p[m]).not.toHaveBeenCalled();
  });
});

describe("GH-122 RV-22: recipients are checked before the database", () => {
  const input = {
    name: "Destinataire",
    phone: "+21620000001",
    address: "Rue B",
    landmark: "",
    locale: "ar" as const,
  };
  it("a blank name or address is 400; a phone that is not +216 and 8 digits is 400 (the database CHECK is never reached)", async () => {
    const { p, service } = port();
    expect(await fieldsOf(service.createRecipient(actor, { ...input, name: "  " }))).toEqual([
      "VALIDATION_FAILED",
      [{ name: "name", reason: "minLength" }],
    ]);
    expect(await fieldsOf(service.createRecipient(actor, { ...input, address: " " }))).toEqual([
      "VALIDATION_FAILED",
      [{ name: "address", reason: "minLength" }],
    ]);
    for (const phone of [
      "+2162000000",
      "+216200000011",
      "20000001",
      "+21620 000001",
      "+216abcdefgh",
      "+21620000001\n",
      "+21600000000", // R102: no Tunisian number starts with 0 or 1
      "+21612345678",
    ]) {
      expect(await fieldsOf(service.createRecipient(actor, { ...input, phone })), phone).toEqual([
        "VALIDATION_FAILED",
        [{ name: "phone", reason: "pattern" }],
      ]);
    }
    expect(p.createRecipient).not.toHaveBeenCalled();
  });

  it("an omitted locale is fr on create, and the stored one is kept on update (null goes to the repo)", async () => {
    const { p, service } = port();
    const noLocale: Omit<typeof input, "locale"> & { locale?: "fr" | "ar" | "en" } = { ...input };
    delete noLocale.locale;
    await service.createRecipient(actor, noLocale);
    expect(p.createRecipient).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({ locale: "fr" }),
      AT,
    );
    await service.updateRecipient(actor, ID, noLocale);
    expect(p.updateRecipient).toHaveBeenCalledWith(
      actor,
      ID,
      expect.objectContaining({ locale: null }),
    );
  });
});

describe("GH-122 RV-19 RV-20: a closed account writes nothing", () => {
  it("answers 403 before any write, for each of the six writes", async () => {
    for (const status of ["closed", "suspended"]) {
      const { p, service } = port({ readAccount: vi.fn(async () => ({ status })) });
      const writes: Array<[string, () => Promise<unknown>]> = [
        ["createAddress", () => service.createAddress(actor, { label: "a", text: "b" })],
        ["updateAddress", () => service.updateAddress(actor, ID, { label: "a", text: "b" })],
        ["deleteAddress", () => service.deleteAddress(actor, ID)],
        [
          "createRecipient",
          () => service.createRecipient(actor, { name: "n", phone: "+21620000001", address: "a" }),
        ],
        [
          "updateRecipient",
          () =>
            service.updateRecipient(actor, ID, { name: "n", phone: "+21620000001", address: "a" }),
        ],
        ["deleteRecipient", () => service.deleteRecipient(actor, ID)],
      ];
      for (const [name, run] of writes)
        expect([status, name, await fieldsOf(run())]).toEqual([
          status,
          name,
          ["ACCESS_DENIED", []],
        ]);
      for (const m of [
        "createAddress",
        "updateAddress",
        "archiveAddress",
        "createRecipient",
        "updateRecipient",
        "archiveRecipient",
      ] as const)
        expect(p[m]).not.toHaveBeenCalled();
    }
    const { service } = port({ readAccount: vi.fn(async () => null) });
    expect(await fieldsOf(service.deleteAddress(actor, ID))).toEqual(["ACCESS_DENIED", []]);
  });
});

describe("GH-122 Q1: DELETE", () => {
  it("is 404 when the id is not the caller's (the repo says so), 204 (undefined) when it is, and uses the injected clock", async () => {
    const { p, service } = port();
    await expect(service.deleteAddress(actor, ID)).resolves.toBeUndefined();
    expect(p.archiveAddress).toHaveBeenCalledWith(actor, ID, AT);
    p.archiveAddress.mockResolvedValueOnce(false);
    expect(await fieldsOf(service.deleteAddress(actor, ID))).toEqual(["NOT_FOUND", []]);
    await service.deleteRecipient(actor, ID);
    expect(p.archiveRecipient).toHaveBeenCalledWith(actor, ID, AT);
    p.archiveRecipient.mockResolvedValueOnce(false);
    expect(await fieldsOf(service.deleteRecipient(actor, ID))).toEqual(["NOT_FOUND", []]);
  });

  it("PATCH of a row that is not the caller's, or is archived, is 404", async () => {
    const { service } = port({
      updateAddress: vi.fn(async () => null),
      updateRecipient: vi.fn(async () => null),
    });
    expect(await fieldsOf(service.updateAddress(actor, ID, { label: "a", text: "b" }))).toEqual([
      "NOT_FOUND",
      [],
    ]);
    expect(
      await fieldsOf(
        service.updateRecipient(actor, ID, { name: "n", phone: "+21620000001", address: "a" }),
      ),
    ).toEqual(["NOT_FOUND", []]);
  });
});

/** SEC4: the proof is the port's to run, inside its transaction. */
const prove = async () => {};

describe("GH-23 R105 M2: closeMe answers the outcome of the definer and ends the sessions after the commit", () => {
  const withSessions = (
    outcome: string,
    destroyAll: SessionsPort["destroyAll"] = vi.fn(async () => 1),
  ) => {
    const warn = vi.fn();
    const { p } = port({ closeAccount: vi.fn(async () => outcome) });
    const service = new MeService({
      port: p as unknown as MePort,
      sessions: { destroyAll },
      now: () => AT,
      warn,
    });
    return { p, service, destroyAll, warn };
  };
  it("closed: the sessions of the account (the person, not the company) are destroyed once, after the close", async () => {
    const merchant: Actor = { accountId: "company", userId: "member", role: "merchant" };
    const { p, service, destroyAll } = withSessions("closed");
    await expect(service.closeMe(merchant, prove)).resolves.toBeUndefined();
    expect(p.closeAccount).toHaveBeenCalledWith(merchant, prove);
    expect(destroyAll).toHaveBeenCalledTimes(1);
    expect(destroyAll).toHaveBeenCalledWith("member");
    expect(p.closeAccount.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(destroyAll).mock.invocationCallOrder[0]!,
    );
  });
  it("activeOrder: 409 STATE_CONFLICT with the field `orders` and the reason `activeOrder`; no session is touched", async () => {
    const { service, destroyAll } = withSessions("activeOrder");
    expect(await fieldsOf(service.closeMe(actor, prove))).toEqual([
      "STATE_CONFLICT",
      [{ name: "orders", reason: "activeOrder" }],
    ]);
    expect(destroyAll).not.toHaveBeenCalled();
  });
  it("GH-182 amountDue: 409 STATE_CONFLICT with the field `amount_due` and the reason `amountDue`; no session is touched", async () => {
    const { service, destroyAll } = withSessions("amountDue");
    expect(await fieldsOf(service.closeMe(actor, prove))).toEqual([
      "STATE_CONFLICT",
      [{ name: "amount_due", reason: "amountDue" }],
    ]);
    expect(destroyAll).not.toHaveBeenCalled();
  });
  it("GH-24 B3 openClaim: 409 STATE_CONFLICT with the field `claims` and the reason `openClaim`; no session is touched", async () => {
    const { service, destroyAll } = withSessions("openClaim");
    expect(await fieldsOf(service.closeMe(actor, prove))).toEqual([
      "STATE_CONFLICT",
      [{ name: "claims", reason: "openClaim" }],
    ]);
    expect(destroyAll).not.toHaveBeenCalled();
  });
  it("alreadyClosed: 401, as a second call answers; no session is touched", async () => {
    const { service, destroyAll } = withSessions("alreadyClosed");
    expect(await fieldsOf(service.closeMe(actor, prove))).toEqual(["AUTH_REQUIRED", []]);
    expect(destroyAll).not.toHaveBeenCalled();
  });
  it("Redis failing after the commit still answers 204: the stored status refuses the sessions, and the failure is logged without any identity", async () => {
    const { service, warn } = withSessions("closed", async () => {
      throw new Error("redis down");
    });
    await expect(service.closeMe(actor, prove)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toContain("redis down");
  });
  it("a database error is not swallowed: the sessions stay and the error reaches the filter (a 500, not a 204)", async () => {
    const { p } = port({
      closeAccount: vi.fn(async () => {
        throw new Error("db");
      }),
    });
    const destroyAll = vi.fn(async () => 1);
    const service = new MeService({ port: p as unknown as MePort, sessions: { destroyAll } });
    await expect(service.closeMe(actor, prove)).rejects.toThrow("db");
    expect(destroyAll).not.toHaveBeenCalled();
  });
});

describe("GH-182 R605: GET /v1/me/balance answers the reader's value for the caller", () => {
  it("passes the actor to the reader and answers both figures", async () => {
    const { p, service } = port({
      balance: vi.fn(async () => ({ returnBalanceMillimes: 5000, amountDueMillimes: 25000 })),
    });
    expect(await service.balance(actor)).toEqual({
      return_balance_millimes: 5000,
      amount_due_millimes: 25000,
    });
    expect(p.balance).toHaveBeenCalledWith(actor);
  });
});
