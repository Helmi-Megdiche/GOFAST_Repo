import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthRequiredError, ServerError } from "../api/errors";
import { useMemoryStorage } from "../storage";
import { findByPhone, findTeamMemberByPhone, sessionForMember } from "./accounts";
import { signIn } from "./auth";
import { FIXTURE_CODES, FIXTURE_PASSWORD } from "./fixtures/accounts";
import { createMockAuth, createMockMerchant } from "./mock-adapters";
import { getSession, setSession, type Session } from "./session";
import {
  archivePickupPoint,
  changeMemberRole,
  inviteMember,
  listPickupPoints,
  listTeam,
  removeTeamMember,
  savePickupPoint,
  setDefaultPickupPoint,
} from "./team";

/** MER6 (PRO-01, PRO-03, EX12): the mock refuses what the API refuses. */

const sessionOf = (phone: string): Session => sessionForMember(findTeamMemberByPhone(phone)!)!;
const HOLDER = "+21671000001";
const ADMIN = "+21671000011";
const USER = "+21671000012";
const INVITE = { name: "Malek R.", phone: "+216 20 111 222", email: null, role: "user" } as const;
const POINT = { label: "Dépôt", text: "5 Rue des Entrepreneurs", landmark: "" };

beforeEach(() => useMemoryStorage());
afterEach(() => vi.unstubAllGlobals());

describe("mock team", () => {
  it("S2: a write of a person removed elsewhere ends the session and tells the guard", async () => {
    const events: string[] = [];
    vi.stubGlobal("window", { dispatchEvent: (event: Event) => events.push(event.type) });
    const removed = sessionOf(USER);
    setSession(removed);
    const row = listTeam(sessionOf(HOLDER)).find((m) => m.name === "Walid H.")!;
    expect(removeTeamMember(sessionOf(HOLDER), row.accountId).status).toBe("ok");
    await expect(createMockMerchant().createPoint(removed, POINT)).rejects.toThrow(
      AuthRequiredError,
    );
    expect(getSession()).toBeNull();
    expect(events).toContain("storage");
  });

  it("PRO-01: lists the holder and the members, oldest first", () => {
    expect(listTeam(sessionOf(ADMIN)).map((m) => [m.name, m.role])).toEqual([
      ["Boutique Yasmine", "admin"],
      ["Yasmine K.", "admin"],
      ["Walid H.", "user"],
    ]);
  });

  it("EX12: a user writes nothing", () => {
    const user = sessionOf(USER);
    const forbidden = { status: "forbidden" };
    expect(inviteMember(user, INVITE)).toEqual(forbidden);
    expect(changeMemberRole(user, user.userId, "admin")).toEqual(forbidden);
    expect(removeTeamMember(user, "usr-yasmine-admin")).toEqual(forbidden);
    expect(savePickupPoint(user, null, POINT)).toEqual(forbidden);
    expect(archivePickupPoint(user, "pup-centre")).toEqual(forbidden);
    expect(listTeam(user)).toHaveLength(3);
    expect(listPickupPoints(user)).toHaveLength(2);
  });

  it("EX12 H5 RV-19: the mock port gives a user the points, not the team nor the company", async () => {
    const port = createMockMerchant();
    const user = sessionOf(USER);
    const forged: Session = { ...user, role: "admin" };
    for (const session of [user, forged]) {
      await expect(port.listMembers(session)).rejects.toBeInstanceOf(ServerError);
      await expect(port.getCompany(session)).rejects.toBeInstanceOf(ServerError);
      await expect(port.getContract(session)).rejects.toBeInstanceOf(ServerError);
      expect(await port.listPoints(session)).toHaveLength(2);
    }
    expect(await port.listMembers(sessionOf(ADMIN))).toHaveLength(3);
  });

  it("EX12 H5 R104: a user is told only whether payment on account is allowed", async () => {
    const port = createMockMerchant();
    const user = sessionOf(USER);
    expect(await port.accountAllowed({ ...user, contract: "validated" })).toBe(true);
    expect(await port.accountAllowed({ ...user, contract: "pending" })).toBe(false);
  });

  it("EX12 RV-19: the stored role decides, not the session's", () => {
    const forged: Session = { ...sessionOf(USER), role: "admin" };
    expect(inviteMember(forged, INVITE)).toEqual({ status: "forbidden" });
  });

  it("SEC2 PRO-01: an invitation makes no person; one live invitation per phone; a member is refused", () => {
    const admin = sessionOf(ADMIN);
    expect(inviteMember(admin, INVITE)).toMatchObject({
      status: "ok",
      value: { status: "invited", name: "Malek R.", expiresAt: expect.any(String) },
    });
    expect(findTeamMemberByPhone("+21620111222")).toBeNull();
    expect(listTeam(admin).map((m) => m.status)).toEqual(["member", "member", "member", "invited"]);
    expect(inviteMember(admin, INVITE)).toEqual({ status: "alreadyInvited" });
    expect(inviteMember(admin, { ...INVITE, phone: USER })).toEqual({ status: "taken" });
  });

  it("SEC2 R101: a phone or an e-mail with an account elsewhere is answered like any other", () => {
    const admin = sessionOf(ADMIN);
    const known = "+21671000002";
    expect(findByPhone(known)).not.toBeNull();
    for (const phone of [known, "+21620111333"]) {
      expect(inviteMember(admin, { ...INVITE, phone, email: "sami.t@example.tn" })).toMatchObject({
        status: "ok",
        value: { status: "invited", phone, email: "sami.t@example.tn" },
      });
    }
  });

  it("SEC2 PRO-01: an invitation leaves the list after 7 days", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-01T10:00:00Z") });
    try {
      const admin = sessionOf(ADMIN);
      inviteMember(admin, INVITE);
      vi.setSystemTime(Date.parse("2026-12-08T09:59:00Z"));
      expect(listTeam(admin)).toHaveLength(4);
      vi.setSystemTime(Date.parse("2026-12-08T10:00:00Z"));
      expect(listTeam(admin)).toHaveLength(3);
      expect(inviteMember(admin, INVITE).status).toBe("ok");
    } finally {
      vi.useRealTimers();
    }
  });

  it("EX12: the last admin stays an admin and stays in the team", () => {
    const admin = sessionOf(ADMIN);
    expect(removeTeamMember(admin, "acc-merchant-validated").status).toBe("ok");
    expect(changeMemberRole(admin, admin.userId, "user")).toEqual({ status: "lastAdmin" });
    expect(removeTeamMember(admin, admin.userId)).toEqual({ status: "lastAdmin" });
  });

  it("SEC2 EX12 PRO-01: the role of an invitation changes, a canceled one is gone and the phone is free", () => {
    const admin = sessionOf(ADMIN);
    const first = inviteMember(admin, { ...INVITE, email: "malek.r@example.tn" });
    const id = first.status === "ok" ? first.value.accountId : "";
    expect(changeMemberRole(admin, id, "admin")).toMatchObject({
      status: "ok",
      value: { status: "invited", role: "admin" },
    });
    expect(removeTeamMember(sessionOf("+21671000002"), id)).toEqual({ status: "notFound" });
    expect(removeTeamMember(admin, id).status).toBe("ok");
    expect(listTeam(admin)).toHaveLength(3);
    const again = inviteMember(admin, { ...INVITE, name: "Nouveau Nom", email: "n@example.tn" });
    expect(again).toMatchObject({
      status: "ok",
      value: { name: "Nouveau Nom", email: "n@example.tn", status: "invited" },
    });
    expect(again.status === "ok" && again.value.accountId).not.toBe(id);
  });

  it("EX12 PRO-01: inviting the phone of a removed person brings them back with the role given", () => {
    const admin = sessionOf(ADMIN);
    removeTeamMember(admin, "usr-walid-user");
    const back = inviteMember(admin, { ...INVITE, name: "Autre Nom", phone: USER, role: "admin" });
    expect(back).toMatchObject({
      status: "ok",
      value: { accountId: "usr-walid-user", name: "Walid H.", role: "admin", status: "member" },
    });
    expect(listTeam(admin)).toHaveLength(3);
    expect(inviteMember(admin, { ...INVITE, phone: USER })).toEqual({ status: "taken" });
  });

  it("EX12: a removed person can no longer sign in, by phone or e-mail", async () => {
    const admin = sessionOf(ADMIN);
    removeTeamMember(admin, "acc-merchant-validated");
    removeTeamMember(admin, "usr-walid-user");
    for (const identifier of [HOLDER, "boutique.yasmine@example.tn", USER]) {
      expect((await signIn(identifier, FIXTURE_PASSWORD)).status).toBe("invalidCredentials");
    }
    expect(listTeam(admin).map((m) => m.name)).toEqual(["Yasmine K."]);
  });
});

describe("mock join page", () => {
  const PHONE = "+21620111222";
  const PASSWORD = "long-enough-pass";
  const auth = createMockAuth();

  async function prove(phone: string) {
    expect((await auth.sendCode(phone, "teamJoin")).status).toBe("sent");
    for (const code of FIXTURE_CODES) {
      if ((await auth.verifyCode(phone, "teamJoin", code)).status === "ok") return;
    }
    throw new Error("no fixture code is right");
  }
  const accept = (invitationId: string, password = PASSWORD) =>
    auth.acceptTeamInvitation({ invitationId, phone: PHONE, password, locale: "fr" }, undefined);

  it("SEC2 PRO-01 R101: the person joins by their own yes, with the role of the invitation", async () => {
    const admin = sessionOf(ADMIN);
    const sent = inviteMember(admin, { ...INVITE, role: "admin" });
    const id = sent.status === "ok" ? sent.value.accountId : "";
    expect(await auth.openTeamInvitations(PHONE, undefined)).toEqual({ status: "notVerified" });
    expect(await accept(id)).toEqual({ status: "notVerified" });
    await prove(PHONE);
    expect(await auth.openTeamInvitations(PHONE, undefined)).toMatchObject({
      status: "ok",
      invitations: [{ id, companyName: "Boutique Yasmine", role: "admin" }],
    });
    expect(await accept(id, "short")).toEqual({ status: "tooShort" });
    for (const easy of ["1234567890", PHONE])
      expect(await accept(id, easy), "SEC4 R101").toEqual({ status: "tooEasy" });
    expect((await accept(id)).status).toBe("created");
    expect(getSession()).toMatchObject({ accountId: admin.accountId, role: "admin" });
    expect(
      listTeam(admin)
        .map((m) => [m.name, m.status])
        .at(-1),
    ).toEqual(["Malek R.", "member"]);
    expect(await accept(id)).toEqual({ status: "notVerified" });
  });

  it("SEC2 PRO-01: a canceled invitation cannot be accepted, and an unknown phone has none", async () => {
    const admin = sessionOf(ADMIN);
    const sent = inviteMember(admin, INVITE);
    const id = sent.status === "ok" ? sent.value.accountId : "";
    await prove(PHONE);
    removeTeamMember(admin, id);
    expect(await auth.openTeamInvitations(PHONE, undefined)).toEqual({
      status: "ok",
      invitations: [],
    });
    expect(await accept(id)).toEqual({ status: "gone" });
    expect(findTeamMemberByPhone(PHONE)).toBeNull();
  });

  it("SEC2 R101: a phone that has an account joins nothing", async () => {
    const known = "+21671000002";
    inviteMember(sessionOf(ADMIN), { ...INVITE, phone: known });
    await prove(known);
    expect(await auth.openTeamInvitations(known, undefined)).toEqual({ status: "phoneTaken" });
  });
});

describe("mock pickup points", () => {
  it("PRO-03: adds, changes and archives; another company's point is not found", () => {
    const admin = sessionOf(ADMIN);
    const created = savePickupPoint(admin, null, POINT);
    const id = created.status === "ok" ? created.value.id : "";
    expect(savePickupPoint(admin, id, { ...POINT, label: "Lac" }).status).toBe("ok");
    expect(listPickupPoints(admin).map((p) => p.label)).toContain("Lac");
    expect(archivePickupPoint(admin, id).status).toBe("ok");
    expect(archivePickupPoint(admin, id).status).toBe("ok");
    expect(listPickupPoints(admin).map((p) => p.label)).not.toContain("Lac");
    expect(savePickupPoint(admin, id, POINT)).toEqual({ status: "notFound" });
    const other = sessionOf("+21671000002");
    expect(listPickupPoints(other)).toEqual([]);
    expect(savePickupPoint(other, "pup-centre", POINT)).toEqual({ status: "notFound" });
    expect(archivePickupPoint(other, "pup-centre")).toEqual({ status: "notFound" });
  });
});

describe("mock default pickup point", () => {
  const defaults = (session: Session) =>
    listPickupPoints(session)
      .filter((p) => p.isDefault)
      .map((p) => p.id);

  it("EX12 PRO-03: one default at most; setting replaces it, repeating it is ok, deleting it leaves none", () => {
    const admin = sessionOf(ADMIN);
    expect(defaults(admin)).toEqual(["pup-centre"]);
    for (let i = 0; i < 2; i++) {
      expect(setDefaultPickupPoint(admin, "pup-charguia").status).toBe("ok");
    }
    expect(defaults(admin)).toEqual(["pup-charguia"]);
    savePickupPoint(admin, "pup-charguia", POINT);
    expect(defaults(admin)).toEqual(["pup-charguia"]);
    archivePickupPoint(admin, "pup-charguia");
    expect(defaults(admin)).toEqual([]);
  });

  it("EX12 PRO-03: a user, another company and a deleted point change no default", () => {
    const admin = sessionOf(ADMIN);
    expect(setDefaultPickupPoint(sessionOf(USER), "pup-charguia")).toEqual({ status: "forbidden" });
    expect(setDefaultPickupPoint(sessionOf("+21671000002"), "pup-charguia")).toEqual({
      status: "notFound",
    });
    archivePickupPoint(admin, "pup-charguia");
    expect(setDefaultPickupPoint(admin, "pup-charguia")).toEqual({ status: "notFound" });
    expect(defaults(admin)).toEqual(["pup-centre"]);
  });
});

describe("mock pickup point pin", () => {
  it("PRO-03 CMD-02: keeps an omitted pin while the address text is the same, drops it otherwise", () => {
    const admin = sessionOf(ADMIN);
    const pin = { x: 10.1805, y: 36.7988 };
    const created = savePickupPoint(admin, null, { ...POINT, pin });
    const id = created.status === "ok" ? created.value.id : "";
    const stored = () => listPickupPoints(admin).find((p) => p.id === id)?.pin;
    expect(stored()).toEqual(pin);
    savePickupPoint(admin, id, { ...POINT, label: "Lac", text: ` ${POINT.text} ` });
    expect(stored()).toEqual(pin);
    savePickupPoint(admin, id, { ...POINT, text: "1 Rue Autre" });
    expect(stored()).toBeNull();
    savePickupPoint(admin, id, { ...POINT, pin });
    savePickupPoint(admin, id, { ...POINT, pin: null });
    expect(stored()).toBeNull();
    expect(listPickupPoints(admin).find((p) => p.id === "pup-centre")?.pin).toBeNull();
  });
});
