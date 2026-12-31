import { beforeEach, describe, expect, it } from "vitest";
import { setClock } from "../order/clock";
import { useMemoryStorage } from "../storage";
import { createAccount, findById, sessionFor } from "./accounts";
import { FIXTURE_ACCOUNTS, FIXTURE_PASSWORD } from "./fixtures/accounts";
import { createMockProfile } from "./mock-adapters";
import { mockCodeFor } from "./otp";

const T0 = Date.parse("2026-11-16T09:00:00Z");
const PHONE = "+21655123456";
const profile = createMockProfile();

beforeEach(() => {
  useMemoryStorage();
  setClock(() => T0);
});

describe("SEC4 ESP-02 R105: the mock asks who closes the account, as the api does", () => {
  it("an account with a password: only the right one closes it", async () => {
    const lina = sessionFor(findById("acc-customer-empty")!);
    expect((await profile.get(lina)).passwordSet).toBe(true);
    expect(await profile.closeAccount(lina, { password: "not-this-one" })).toEqual({
      status: "wrongPassword",
    });
    expect(await profile.closeAccount(lina, { phoneCode: "123456" })).toEqual({
      status: "otherProof",
    });
    expect(await profile.sendClosingCode(lina)).toEqual({ status: "otherProof" });
    expect(findById(lina.accountId)?.status).toBe("active");
    expect(await profile.closeAccount(lina, { password: FIXTURE_PASSWORD })).toEqual({
      status: "closed",
    });
  });

  it("an account made with Google: a code to its phone", async () => {
    const made = createAccount({
      kind: "customer",
      name: "Test Google",
      phone: PHONE,
      google: true,
    });
    if (made.status !== "created") throw new Error(made.status);
    const session = sessionFor(made.account);
    expect((await profile.get(session)).passwordSet).toBe(false);
    expect(await profile.closeAccount(session, { password: FIXTURE_PASSWORD })).toEqual({
      status: "otherProof",
    });
    expect(await profile.closeAccount(session, { phoneCode: "000000" })).toEqual({
      status: "noCode",
    });
    expect((await profile.sendClosingCode(session)).status).toBe("sent");
    expect(await profile.closeAccount(session, { phoneCode: "000000" })).toMatchObject({
      status: "wrongCode",
    });
    const phoneCode = mockCodeFor({ channel: "sms", value: PHONE }, "accountClose")!;
    expect(await profile.closeAccount(session, { phoneCode })).toEqual({ status: "closed" });
  });

  it("what holds the closing back is said before the proof is looked at", async () => {
    const due = FIXTURE_ACCOUNTS.find((a) => a.id === "acc-customer-return-due")!;
    const session = sessionFor(findById(due.id)!);
    expect(await profile.closeAccount(session, { password: "not-this-one" })).toMatchObject({
      status: "refused",
    });
  });
});
