import { describe, expect, it, vi } from "vitest";
import type { Actor } from "../http/session.ts";
import { nameCursorOf } from "../merchants/name-cursor.ts";
import { RecordsService, type RecordListQuery, type RecordsPort } from "./records.service.ts";

// BOR7 RV-22: what the input alone decides is answered by the service, before the port (the database) is called.

const actor = (role: Actor["role"] = "operations"): Actor => ({
  userId: "u1",
  accountId: "u1",
  role,
});
const AT = new Date("2026-12-20T10:00:00Z");

function setup() {
  const port = {
    list: vi.fn<RecordsPort["list"]>(async () => ({ items: [], counts: null, next_cursor: null })),
    get: vi.fn<RecordsPort["get"]>(async () => null),
    create: vi.fn<RecordsPort["create"]>(),
    update: vi.fn<RecordsPort["update"]>(),
    setSuspension: vi.fn<RecordsPort["setSuspension"]>(),
    closeFormerMember: vi.fn<RecordsPort["closeFormerMember"]>(),
  };
  const svc = new RecordsService({ port, now: () => AT });
  const sent = (): RecordListQuery => port.list.mock.calls[0]![1];
  return { svc, port, sent };
}

describe("BOR7 listCustomerRecords", () => {
  it("BO-10 DR12: q is trimmed: a contains pattern for the name, a prefix for the tax number, the text itself for the phone", async () => {
    const { svc, sent } = setup();
    await svc.list(actor(), { q: "  a%b_c\\d ", limit: 20 });
    expect(sent().search).toEqual({
      name: "%a\\%b\\_c\\\\d%",
      taxNumber: "a\\%b\\_c\\\\d%",
      phone: "a%b_c\\d",
    });
    expect(sent().at).toEqual(AT);
  });

  it("BO-10 DR12: a blank q is no filter; NUL is 400 invalid and nothing is read", async () => {
    const { svc, port, sent } = setup();
    await svc.list(actor(), { q: "   ", limit: 20 });
    expect(sent().search).toBeUndefined();
    port.list.mockClear();
    await expect(svc.list(actor(), { q: "a\0b", limit: 20 })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "q", reason: "invalid" }],
    });
    expect(port.list).not.toHaveBeenCalled();
  });

  it("BO-10: a cursor is read; one that is not ours is 400 invalid", async () => {
    const { svc, port, sent } = setup();
    const id = "11111111-1111-4111-8111-111111111111";
    await svc.list(actor(), { cursor: nameCursorOf("", id), limit: 20 });
    expect(sent().after).toEqual(["", id]);
    port.list.mockClear();
    await expect(svc.list(actor(), { cursor: "x", limit: 20 })).rejects.toMatchObject({
      fields: [{ name: "cursor", reason: "invalid" }],
    });
    expect(port.list).not.toHaveBeenCalled();
  });

  it.each(["agent", "customer_service"] as const)(
    "BO-10 DR02 DR14: %s gets 403 on the finance views, and reads nothing",
    async (role) => {
      const { svc, port } = setup();
      for (const view of ["overdue", "to_approve"] as const)
        await expect(svc.list(actor(role), { view, limit: 20 })).rejects.toMatchObject({
          code: "ACCESS_DENIED",
        });
      expect(port.list).not.toHaveBeenCalled();
      await svc.list(actor(role), { view: "merchant", limit: 20 });
      expect(port.list).toHaveBeenCalled();
    },
  );
});

describe("BOR8 the view of the suspended customers", () => {
  it.each(["agent", "customer_service", "accountant"] as const)(
    "BO-10 DR12: %s reads the view `suspended`, which holds no money",
    async (role) => {
      const { svc, sent } = setup();
      await svc.list(actor(role), { view: "suspended", limit: 20 });
      expect(sent().view).toBe("suspended");
    },
  );
});

describe("BOR7 get, create and update", () => {
  it("BO-10: an unknown record is 404", async () => {
    await expect(setup().svc.get(actor(), "c1")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("BO-10 DR13: create trims, defaults the language to French and refuses what the kind does not take", async () => {
    const { svc, port } = setup();
    await svc.create(actor(), {
      kind: "merchant",
      name: " A ",
      contact_name: " B ",
      phone: "+21620000001",
      tax_number: " 1 ",
    });
    expect(port.create).toHaveBeenCalledWith(
      actor(),
      {
        kind: "merchant",
        name: "A",
        contact_name: "B",
        phone: "+21620000001",
        email: null,
        tax_number: "1",
        billing_address: null,
        locale: "fr",
      },
      AT,
    );
    port.create.mockClear();
    const refused: [Record<string, unknown>, string, string][] = [
      [{ kind: "merchant" }, "contact_name", "required"],
      [{ kind: "individual", contact_name: "B" }, "contact_name", "invalid"],
      [{ kind: "individual", billing_address: "Rue B" }, "billing_address", "invalid"],
      [{ kind: "individual", tax_number: "1" }, "tax_number", "invalid"],
      [{ kind: "individual", name: "  " }, "name", "minLength"],
    ];
    for (const [over, name, reason] of refused)
      await expect(
        svc.create(actor(), { name: "A", phone: "+21620000001", ...over } as never),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED", fields: [{ name, reason }] });
    expect(port.create).not.toHaveBeenCalled();
  });

  it("BO-10 DR13: update hands over only the fields sent, trimmed; null is a value", async () => {
    const { svc, port } = setup();
    await svc.update(actor(), "c1", { name: " A ", tax_number: null });
    expect(port.update).toHaveBeenCalledWith(actor(), "c1", { name: "A", tax_number: null }, AT);
    port.update.mockClear();
    await expect(svc.update(actor(), "c1", { contact_name: " " })).rejects.toMatchObject({
      fields: [{ name: "contact_name", reason: "minLength" }],
    });
    expect(port.update).not.toHaveBeenCalled();
  });
});

describe("BOR8 suspend and reopen", () => {
  it.each([
    ["suspend", true],
    ["reopen", false],
  ] as const)("BO-10 DR13: %s trims the reason", async (method, suspended) => {
    const { svc, port } = setup();
    await svc[method](actor(), "c1", "  Motif  ");
    expect(port.setSuspension).toHaveBeenCalledWith(actor(), "c1", suspended, "Motif", AT);
  });

  it.each(["suspend", "reopen"] as const)(
    "BO-10 DR13: %s refuses a blank or NUL reason before the port",
    async (method) => {
      const { svc, port } = setup();
      for (const [text, reason] of [
        ["   ", "minLength"],
        ["a\0b", "invalid"],
      ] as const)
        await expect(svc[method](actor(), "c1", text)).rejects.toMatchObject({
          code: "VALIDATION_FAILED",
          fields: [{ name: "reason", reason }],
        });
      expect(port.setSuspension).not.toHaveBeenCalled();
    },
  );
});
