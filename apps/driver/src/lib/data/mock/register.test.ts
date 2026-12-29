import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODE_LOCK_MS,
  CODE_MAX_ATTEMPTS,
  CODE_RESEND_DELAY_MS,
  CODE_VALIDITY_MS,
} from "@fastgo/domain";
import { createMockAuthPort, enrollDevice, getDeviceId } from "./auth";
import { OFFLINE_KEY } from "./tables";
import { SAMI, WALID } from "../fixtures/drivers";

const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);
const UNKNOWN = "+21629999999";
const PIN = "9071";
const BAD_CODE = "000000";
const auth = createMockAuthPort();
const right = { phone: WALID.phone, code: WALID.smsCode, pin: PIN };
const dump = () => JSON.stringify(Object.fromEntries(Object.entries(localStorage)));

// A whole run of characters: four digits also turn up by chance inside a random id, salt or hash.
const whole = (secret: string) =>
  new RegExp(`(?<![0-9a-f]-?)${secret.replace("+", "\\+")}(?!-?[0-9a-f])`);

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("LIV-01 mock first launch", () => {
  it("LIV-01 send, register, then the chosen PIN signs in; no secret is stored", async () => {
    expect(await auth.sendRegistrationCode(WALID.phone)).toEqual({
      ok: true,
      resendAt: T0 + CODE_RESEND_DELAY_MS,
    });
    expect(await auth.registerPhone(right)).toEqual({ ok: true });
    expect(auth.currentSession()).toBeNull();
    expect(await auth.deviceStatus()).toMatchObject({
      known: true,
      driver: { firstName: "Walid" },
    });
    expect(await auth.signIn("1111")).toEqual({ ok: false, reason: "wrong" });
    expect(await auth.signIn(PIN)).toMatchObject({ ok: true });
    for (const secret of [PIN, WALID.smsCode, WALID.phone, WALID.phone.slice(4)]) {
      expect(dump()).not.toMatch(whole(secret));
    }
  });

  it("LIV-01 a known and an unknown number get the same answers", async () => {
    for (const phone of [WALID.phone, UNKNOWN]) {
      localStorage.clear();
      expect(await auth.sendRegistrationCode(phone)).toEqual({
        ok: true,
        resendAt: T0 + CODE_RESEND_DELAY_MS,
      });
      expect(await auth.sendRegistrationCode(phone)).toEqual({
        ok: false,
        reason: "rateLimited",
        retryAt: T0 + CODE_RESEND_DELAY_MS,
      });
      expect(await auth.registerPhone({ phone, code: BAD_CODE, pin: PIN })).toEqual({
        ok: false,
        reason: "wrongCode",
        attemptsLeft: CODE_MAX_ATTEMPTS - 1,
      });
    }
    // The right fixture code on a number nobody registered is wrong too.
    expect(await auth.registerPhone({ ...right, phone: UNKNOWN })).toMatchObject({
      reason: "wrongCode",
    });
    expect(await auth.deviceStatus()).toEqual({ known: false });
  });

  it("LIV-01 noCode, expired, then the lock after the last try", async () => {
    expect(await auth.registerPhone(right)).toEqual({ ok: false, reason: "noCode" });
    await auth.sendRegistrationCode(WALID.phone);
    vi.setSystemTime(T0 + CODE_VALIDITY_MS);
    expect(await auth.registerPhone(right)).toEqual({ ok: false, reason: "expired" });
    await auth.sendRegistrationCode(WALID.phone);
    for (let left = CODE_MAX_ATTEMPTS - 1; left >= 0; left--) {
      expect(await auth.registerPhone({ ...right, code: BAD_CODE })).toEqual({
        ok: false,
        reason: "wrongCode",
        attemptsLeft: left,
      });
    }
    const retryAt = T0 + CODE_VALIDITY_MS + CODE_LOCK_MS;
    expect(await auth.registerPhone(right)).toEqual({ ok: false, reason: "locked", retryAt });
    expect(await auth.sendRegistrationCode(WALID.phone)).toEqual({
      ok: false,
      reason: "rateLimited",
      retryAt,
    });
  });

  it("LIV-01 the registration is used once", async () => {
    await auth.sendRegistrationCode(WALID.phone);
    await auth.registerPhone(right);
    expect(await auth.registerPhone(right)).toEqual({ ok: false, reason: "deviceTaken" });
    localStorage.removeItem("fg.driver.mock.devices");
    vi.setSystemTime(T0 + CODE_RESEND_DELAY_MS);
    await auth.sendRegistrationCode(WALID.phone);
    expect(await auth.registerPhone(right)).toMatchObject({ reason: "wrongCode" });
  });

  it("LIV-01 a phone in use answers deviceTaken and keeps the code", async () => {
    enrollDevice(getDeviceId(), SAMI.id);
    await auth.sendRegistrationCode(WALID.phone);
    expect(await auth.registerPhone(right)).toEqual({ ok: false, reason: "deviceTaken" });
    localStorage.removeItem("fg.driver.mock.devices");
    expect(await auth.registerPhone(right)).toEqual({ ok: true });
  });

  it("LIV-01 bad input, offline, and storage that refuses", async () => {
    expect(await auth.sendRegistrationCode("12")).toEqual({ ok: false, reason: "badPhone" });
    expect(await auth.registerPhone({ ...right, pin: "1" })).toEqual({
      ok: false,
      reason: "badPin",
    });
    localStorage.setItem(OFFLINE_KEY, "1");
    expect(await auth.sendRegistrationCode(WALID.phone)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(await auth.registerPhone(right)).toEqual({ ok: false, reason: "unavailable" });
    localStorage.clear();
    const spy = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("refused");
    });
    expect(await auth.sendRegistrationCode(WALID.phone)).toEqual({ ok: false, reason: "storage" });
    expect(await auth.registerPhone(right)).toEqual({ ok: false, reason: "storage" });
    spy.mockRestore();
  });
});
