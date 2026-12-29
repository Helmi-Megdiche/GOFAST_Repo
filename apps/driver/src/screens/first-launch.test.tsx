import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigationType } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODE_RESEND_DELAY_MS } from "@fastgo/domain";
import { messages } from "@fastgo/i18n";
import { App } from "../app";
import { driverAuthPort, type RegisterResult } from "../lib/data";
import { WALID } from "../lib/data/fixtures/drivers";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.fr.driverApp;
const f = t.firstLaunch;
const PIN = "9071";
const BAD_CODE = "000000";
const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);

let host: HTMLDivElement;
let root: Root;
let where = "";
let navigation = "";
function Probe() {
  const { pathname, search, state } = useLocation();
  const type = useNavigationType();
  useEffect(() => {
    where = `${pathname}${search}${state === null ? "" : JSON.stringify(state)}`;
    navigation = type;
  });
  return null;
}

/** Lets the async port calls (crypto included) finish. */
const settle = () =>
  act(async () => {
    // The mock hashes with crypto.subtle: real time, not only microtasks.
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  });

async function open() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/fr/premiere-connexion"]}>
        <App />
        <Probe />
      </MemoryRouter>,
    );
  });
  await settle();
}

const heading = () => host.querySelector("h1")?.textContent;
const alertText = () => host.querySelector("[role=alert]")?.textContent ?? "";
const input = () => host.querySelector("input") as HTMLInputElement;
const button = (name: string) =>
  [...host.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
  )!;

async function click(name: string) {
  await act(async () => button(name).click());
  await settle();
}
async function type(value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit() {
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}
async function pin(digits: string) {
  for (const digit of digits) await click(digit);
}

async function toCode() {
  await open();
  await type(WALID.phone.slice(4));
  await submit();
}
async function toPin(code: string = WALID.smsCode) {
  await toCode();
  await type(code);
  await submit();
}

// A whole run of characters: four digits also turn up by chance inside a random id, salt or hash.
const whole = (secret: string) =>
  new RegExp(`(?<![0-9a-f]-?)${secret.replace("+", "\\+")}(?!-?[0-9a-f])`);

const nothingSecret = () => {
  const stored = JSON.stringify(Object.fromEntries(Object.entries(localStorage)));
  const session = JSON.stringify(Object.fromEntries(Object.entries(sessionStorage)));
  for (const secret of [PIN, WALID.smsCode, WALID.phone, WALID.phone.slice(4)]) {
    for (const place of [stored, session, where, document.body.innerHTML]) {
      expect(place).not.toMatch(whole(secret));
    }
  }
};

// Whole screens typed key by key: 1.3 s each on a quiet machine, too near the default 5 s on a loaded runner.
vi.setConfig({ testTimeout: 20_000 });

beforeEach(() => {
  localStorage.clear();
  where = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("LIV-01 first launch screen", () => {
  it("LIV-01 number, code, PIN twice: enrols, signs in, leaves nothing secret", async () => {
    await toPin();
    expect(heading()).toBe(f.pin.choose);
    await pin(PIN);
    expect(heading()).toBe(f.pin.confirm);
    await pin(PIN);
    expect(where).toBe("/fr/missions");
    expect(navigation).toBe("REPLACE");
    expect(driverAuthPort().currentSession()?.firstName).toBe("Walid");
    nothingSecret();
  });

  it("LIV-01 an invalid number is refused on the phone step", async () => {
    const send = vi.spyOn(driverAuthPort(), "sendRegistrationCode");
    await open();
    await type("123");
    await submit();
    expect(alertText()).toContain(f.phone.invalid);
    expect(send).not.toHaveBeenCalled();
  });

  it("LIV-01 a wrong code, then the right one: the same PIN, no PIN step", async () => {
    const register = vi.spyOn(driverAuthPort(), "registerPhone");
    await toPin(BAD_CODE);
    await pin(PIN);
    await pin(PIN);
    expect(heading()).toBe(f.code.title);
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
    expect(alertText()).toContain("4");
    await type(WALID.smsCode);
    await submit();
    expect(where).toBe("/fr/missions");
    expect(register.mock.calls.map(([i]) => i.pin)).toEqual([PIN, PIN]);
  });

  it("LIV-01 two different PINs start again", async () => {
    const register = vi.spyOn(driverAuthPort(), "registerPhone");
    await toPin();
    await pin(PIN);
    await pin("1111");
    expect(heading()).toBe(f.pin.choose);
    expect(alertText()).toContain(f.pin.mismatch);
    expect(register).not.toHaveBeenCalled();
  });

  const answer = async (result: RegisterResult) => {
    vi.spyOn(driverAuthPort(), "registerPhone").mockResolvedValueOnce(result);
    await toPin();
    await pin(PIN);
    await pin(PIN);
  };

  it.each([
    ["expired", f.code.expired],
    ["noCode", f.code.noCode],
    ["busy", f.code.busy],
  ] as const)("LIV-01 %s goes back to the code step", async (reason, message) => {
    await answer({ ok: false, reason });
    expect(heading()).toBe(f.code.title);
    expect(input().value).toBe("");
    expect(alertText()).toContain(message);
  });

  it("LIV-01 locked: Continue and resend wait for the time", async () => {
    await answer({ ok: false, reason: "locked", retryAt: Date.now() + 3_600_000 });
    expect(heading()).toBe(f.code.title);
    expect(alertText()).toContain("Trop d'essais");
    expect(button(f.code.submit).disabled).toBe(true);
    expect(button(f.code.resend)?.disabled ?? true).toBe(true);
  });

  it("LIV-01 deviceTaken goes to sign-in and never signs in", async () => {
    const signIn = vi.spyOn(driverAuthPort(), "signIn");
    await answer({ ok: false, reason: "deviceTaken" });
    expect(where).toBe(AT_SIGN_IN);
    expect(signIn).not.toHaveBeenCalled();
  });

  it("LIV-01 retry after unavailable sends the same thing again", async () => {
    const register = vi.spyOn(driverAuthPort(), "registerPhone");
    await answer({ ok: false, reason: "unavailable" });
    expect(heading()).toBe(f.pin.confirm);
    expect(alertText()).toContain(t.genericError);
    await click(t.retry);
    expect(where).toBe("/fr/missions");
    expect(register.mock.calls.at(-1)![0]).toEqual(register.mock.calls.at(-2)![0]);
  });

  it("LIV-01 retry after a lost answer that got through signs in, without registering again", async () => {
    const register = vi.spyOn(driverAuthPort(), "registerPhone");
    await answer({ ok: false, reason: "unavailable" });
    vi.spyOn(driverAuthPort(), "deviceStatus").mockResolvedValueOnce({
      known: true,
      driver: { firstName: "Walid" },
      lockedUntil: null,
    });
    const signIn = vi
      .spyOn(driverAuthPort(), "signIn")
      .mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    register.mockClear();
    await click(t.retry);
    expect(register).not.toHaveBeenCalled();
    expect(signIn).toHaveBeenCalledWith(PIN);
    expect(where).toBe("/fr/connexion");
  });

  it("LIV-01 reload: a 429 on send still opens the code step", async () => {
    vi.spyOn(driverAuthPort(), "sendRegistrationCode").mockResolvedValueOnce({
      ok: false,
      reason: "rateLimited",
      retryAt: Date.now() + 30_000,
    });
    await toCode();
    expect(heading()).toBe(f.code.title);
    expect(host.textContent).toContain("Un nouveau code sera possible");
  });

  it("LIV-01 the same number before resendAt is not sent again; a resend clears the code", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const send = vi.spyOn(driverAuthPort(), "sendRegistrationCode");
    await toCode();
    await click(f.code.changeNumber);
    expect(heading()).toBe(f.phone.title);
    await submit();
    expect(send).toHaveBeenCalledTimes(1);
    vi.setSystemTime(T0 + CODE_RESEND_DELAY_MS);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 1100)));
    await type("12");
    await click(f.code.resend);
    expect(send).toHaveBeenCalledTimes(2);
    expect(input().value).toBe("");
  });

  it("LIV-01 a running resend does not say the phone is being registered", async () => {
    const send = vi.spyOn(driverAuthPort(), "sendRegistrationCode");
    send.mockResolvedValueOnce({ ok: true, resendAt: 0 });
    await toCode();
    send.mockReturnValueOnce(new Promise(() => {}));
    await click(f.code.resend);
    expect(button(f.code.submit).disabled).toBe(true);
    expect(host.textContent).not.toContain(f.pin.saving);
  });

  it("LIV-01 a double submit sends once", async () => {
    const send = vi.spyOn(driverAuthPort(), "sendRegistrationCode");
    await open();
    await type(WALID.phone.slice(4));
    await act(async () => {
      const form = host.querySelector("form")!;
      for (let i = 0; i < 2; i++) {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      }
    });
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("LIV-01 a known phone goes to sign-in; a lost lookup offers a retry", async () => {
    const lookup = vi
      .spyOn(driverAuthPort(), "deviceStatus")
      .mockRejectedValueOnce(new Error("network"));
    await open();
    expect(alertText()).toContain(t.genericError);
    lookup.mockResolvedValueOnce({ known: true, driver: { firstName: "X" }, lockedUntil: null });
    await click(t.retry);
    expect(where).toBe("/fr/connexion");
  });

  const known = (firstName = "Walid") =>
    ({ known: true, driver: { firstName }, lockedUntil: null }) as const;
  const lookupSays = (
    status: Awaited<ReturnType<ReturnType<typeof driverAuthPort>["deviceStatus"]>>,
  ) => vi.spyOn(driverAuthPort(), "deviceStatus").mockResolvedValue(status);
  const spies = () => ({
    register: vi.spyOn(driverAuthPort(), "registerPhone"),
    signIn: vi.spyOn(driverAuthPort(), "signIn"),
    send: vi.spyOn(driverAuthPort(), "sendRegistrationCode"),
  });
  const notice = () => host.textContent?.includes(t.signIn.alreadyRegistered);
  const AT_SIGN_IN = '/fr/connexion{"notice":"alreadyRegistered"}';

  /** A registration whose answer was lost: the driver is on the confirm step with the retry. */
  const unsure = async (resendAt?: number) => {
    const s = spies();
    if (resendAt !== undefined) s.send.mockResolvedValueOnce({ ok: true, resendAt });
    await answer({ ok: false, reason: "unavailable" });
    s.register.mockClear();
    s.send.mockClear();
    return s;
  };

  it("LIV-01 unsure, then another number: never signs in with it", async () => {
    const s = await unsure();
    await click(f.back);
    await click(f.code.changeNumber);
    await type("22000111");
    await submit();
    expect(heading()).toBe(f.code.title);
    lookupSays(known());
    await type(WALID.smsCode);
    await submit();
    await pin(PIN);
    await pin(PIN);
    expect(where).toBe(AT_SIGN_IN);
    expect(s.signIn).not.toHaveBeenCalled();
    expect(s.register).not.toHaveBeenCalled();
  });

  it("LIV-01 unsure, then another PIN: never signs in with it", async () => {
    const s = await unsure();
    await click(f.back);
    await submit();
    lookupSays(known());
    await pin("1111");
    await pin("1111");
    expect(where).toBe(AT_SIGN_IN);
    expect(s.signIn).not.toHaveBeenCalled();
    expect(s.register).not.toHaveBeenCalled();
  });

  it("LIV-01 two unsure requests with different PINs: neither is tried on an enrolled phone", async () => {
    const s = await unsure();
    await click(f.back);
    await submit();
    s.register.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    await pin("1111");
    await pin("1111");
    expect(s.register).toHaveBeenCalledTimes(1);
    lookupSays(known());
    await click(t.retry);
    expect(where).toBe(AT_SIGN_IN);
    expect(s.signIn).not.toHaveBeenCalled();
  });

  it("LIV-01 unsure with one PIN, then another, then the first again: still not signed in", async () => {
    const s = await unsure();
    for (const digits of ["1111", PIN]) {
      await click(f.back);
      await submit();
      if (digits === PIN) lookupSays(known());
      else s.register.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
      await pin(digits);
      await pin(digits);
    }
    expect(where).toBe(AT_SIGN_IN);
    expect(s.signIn).not.toHaveBeenCalled();
  });

  it("LIV-01 unsure, then another PIN answered ok: the earlier request may be the one that enrolled, no sign-in", async () => {
    const s = await unsure();
    await click(f.back);
    await submit();
    s.register.mockImplementationOnce(async () => {
      lookupSays(known());
      return { ok: true };
    });
    await pin("1111");
    await pin("1111");
    expect(where).toBe(AT_SIGN_IN);
    expect(s.signIn).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "noCode" } as const,
    { reason: "busy" } as const,
    { reason: "expired" } as const,
    { reason: "wrongCode", attemptsLeft: 4 } as const,
  ])("LIV-01 unsure, then $reason: a resend still looks the phone up first", async (refusal) => {
    const s = await unsure(0);
    s.register.mockResolvedValueOnce({ ok: false, ...refusal });
    await click(t.retry);
    expect(heading()).toBe(f.code.title);
    lookupSays(known());
    await click(f.code.resend);
    expect(where).toBe(AT_SIGN_IN);
    expect(s.send).not.toHaveBeenCalled();
  });

  it("LIV-01 unsure, then locked: once the lock is over, a resend still looks the phone up first", async () => {
    const s = await unsure(0);
    s.register.mockResolvedValueOnce({ ok: false, reason: "locked", retryAt: Date.now() + 10 });
    await click(t.retry);
    await settle();
    lookupSays(known());
    await click(f.code.resend);
    expect(where).toBe(AT_SIGN_IN);
    expect(s.send).not.toHaveBeenCalled();
  });

  it("LIV-01 the code cannot be edited while it is being sent", async () => {
    const s = spies();
    await answer({ ok: false, reason: "wrongCode", attemptsLeft: 4 });
    let finish!: (result: { ok: false; reason: "unavailable" }) => void;
    s.register.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await type(WALID.smsCode);
    await submit();
    await type("12");
    expect(input().value).toBe(WALID.smsCode);
    await act(async () => finish({ ok: false, reason: "unavailable" }));
    await settle();
  });

  it("LIV-01 the notice on sign-in is gone at the first key press", async () => {
    lookupSays({ known: false });
    vi.spyOn(driverAuthPort(), "registerPhone").mockImplementationOnce(async () => {
      lookupSays(known());
      return { ok: false, reason: "deviceTaken" };
    });
    await toPin();
    await pin(PIN);
    await pin(PIN);
    expect(where).toBe(AT_SIGN_IN);
    expect(notice()).toBe(true);
    await click("1");
    expect(notice()).toBe(false);
  });

  it("LIV-01 unsure, resend: an enrolled phone goes to sign-in, nothing is sent", async () => {
    const s = await unsure(0);
    await click(f.back);
    lookupSays(known());
    await click(f.code.resend);
    expect(where).toBe(AT_SIGN_IN);
    expect(s.send).not.toHaveBeenCalled();
  });

  it.each([
    ["the same number, not sent again", WALID.phone.slice(4)],
    ["another number", "22000111"],
  ])("LIV-01 unsure, %s: an enrolled phone goes to sign-in", async (_, number) => {
    const s = await unsure();
    await click(f.back);
    await click(f.code.changeNumber);
    lookupSays(known());
    await type(number);
    await submit();
    expect(where).toBe(AT_SIGN_IN);
    expect(s.send).not.toHaveBeenCalled();
  });

  it.each(["lost", "rate limited"])(
    "LIV-01 unsure, a %s lookup stops a send where the driver is",
    async (kind) => {
      const s = await unsure(0);
      await click(f.back);
      const lookup = vi.spyOn(driverAuthPort(), "deviceStatus");
      if (kind === "lost") lookup.mockRejectedValue(new Error("network"));
      else lookup.mockResolvedValue(known(""));
      await click(f.code.resend);
      expect(heading()).toBe(f.code.title);
      expect(alertText()).toContain(t.genericError);
      await click(f.code.changeNumber);
      await type("22000111");
      await submit();
      expect(heading()).toBe(f.phone.title);
      expect(alertText()).toContain(t.genericError);
      expect(s.send).not.toHaveBeenCalled();
    },
  );

  it("LIV-01 unsure, an unknown phone: the code is sent", async () => {
    const s = await unsure(0);
    await click(f.back);
    await click(f.code.resend);
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("LIV-01 a lookup with no first name is not an enrolment", async () => {
    const s = await unsure();
    lookupSays(known(""));
    await click(t.retry);
    expect(heading()).toBe(f.pin.confirm);
    expect(alertText()).toContain(t.genericError);
    expect(s.signIn).not.toHaveBeenCalled();
    expect(s.register).not.toHaveBeenCalled();
  });

  it("LIV-01 leaving the phone step ignores the late answer of the lookup", async () => {
    const s = await unsure();
    await click(f.back);
    await click(f.code.changeNumber);
    let late!: (status: ReturnType<typeof known>) => void;
    vi.spyOn(driverAuthPort(), "deviceStatus").mockReturnValueOnce(
      new Promise((resolve) => (late = resolve)),
    );
    await submit();
    await act(async () => host.querySelector<HTMLAnchorElement>("a[aria-label]")!.click());
    await act(async () => late(known()));
    await settle();
    expect(where).toBe("/fr/connexion");
    expect(s.send).not.toHaveBeenCalled();
  });

  it("LIV-01 the code step cannot be left while a request runs", async () => {
    const send = vi.spyOn(driverAuthPort(), "sendRegistrationCode");
    send.mockResolvedValueOnce({ ok: true, resendAt: 0 });
    await toCode();
    send.mockReturnValueOnce(new Promise(() => {}));
    await click(f.code.resend);
    expect(button(f.code.changeNumber).disabled).toBe(true);
  });

  it("LIV-01 the code error is linked to the field", async () => {
    await toCode();
    expect(input().getAttribute("aria-describedby")).toBeNull();
    await submit();
    const id = input().getAttribute("aria-describedby")!;
    expect(document.getElementById(id)?.textContent).toContain("Saisissez les 6 chiffres");
  });

  const locked = async () => {
    const register = vi.spyOn(driverAuthPort(), "registerPhone");
    await answer({ ok: false, reason: "locked", retryAt: Date.now() + 3_600_000 });
    register.mockClear();
    return register;
  };

  it("LIV-01 the lock ends by itself", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    vi.setSystemTime(T0);
    await locked();
    await act(async () => void (await vi.advanceTimersByTimeAsync(3_600_000)));
    expect(alertText()).toBe("");
    expect(button(f.code.submit).disabled).toBe(false);
  });

  it("LIV-01 Enter in a locked form sends nothing", async () => {
    const register = await locked();
    await type(WALID.smsCode);
    await submit();
    expect(heading()).toBe(f.code.title);
    expect(register).not.toHaveBeenCalled();
  });

  it("LIV-01 the lock of one number does not hold for another", async () => {
    await locked();
    await click(f.code.changeNumber);
    await type("22000111");
    await submit();
    expect(button(f.code.submit).disabled).toBe(false);
    expect(alertText()).toBe("");
  });

  it("LIV-01 changing the number forgets the PIN", async () => {
    const register = vi.spyOn(driverAuthPort(), "registerPhone");
    await toPin(BAD_CODE);
    await pin(PIN);
    await pin(PIN);
    register.mockClear();
    await click(f.code.changeNumber);
    await submit();
    await type(WALID.smsCode);
    await submit();
    expect(heading()).toBe(f.pin.choose);
    expect(register).not.toHaveBeenCalled();
  });

  it("LIV-01 a refused PIN starts the PIN again", async () => {
    await answer({ ok: false, reason: "badPin" });
    expect(heading()).toBe(f.pin.choose);
    expect(alertText()).toContain(t.genericError);
  });

  it("LIV-01 a refused number goes back to the phone step", async () => {
    await answer({ ok: false, reason: "badPhone" });
    expect(heading()).toBe(f.phone.title);
    expect(alertText()).toContain(f.phone.invalid);
  });

  it("LIV-01 a phone that cannot keep its registration says so", async () => {
    await answer({ ok: false, reason: "storage" });
    expect(alertText()).toContain(f.storage);
  });

  it.each([
    ["storage", f.storage],
    ["unavailable", t.genericError],
    ["badPhone", f.phone.invalid],
  ] as const)("LIV-01 a send that fails with %s says so", async (reason, message) => {
    vi.spyOn(driverAuthPort(), "sendRegistrationCode").mockResolvedValueOnce({ ok: false, reason });
    await toCode();
    expect(heading()).toBe(f.phone.title);
    expect(alertText()).toContain(message);
  });

  it.each([
    ["storage", f.code.title, f.storage],
    ["unavailable", f.code.title, t.genericError],
    ["badPhone", f.phone.title, f.phone.invalid],
  ] as const)("LIV-01 a resend that fails with %s says so", async (reason, title, message) => {
    const send = vi.spyOn(driverAuthPort(), "sendRegistrationCode");
    send.mockResolvedValueOnce({ ok: true, resendAt: 0 });
    await toCode();
    send.mockResolvedValueOnce({ ok: false, reason });
    await click(f.code.resend);
    expect(heading()).toBe(title);
    expect(alertText()).toContain(message);
  });
});
