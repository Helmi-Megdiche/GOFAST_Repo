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
  new RegExp(`(?<![0-9a-f])${secret.replace("+", "\\+")}(?![0-9a-f])`);

const nothingSecret = () => {
  const stored = JSON.stringify(Object.fromEntries(Object.entries(localStorage)));
  const session = JSON.stringify(Object.fromEntries(Object.entries(sessionStorage)));
  for (const secret of [PIN, WALID.smsCode, WALID.phone, WALID.phone.slice(4)]) {
    for (const place of [stored, session, where, document.body.innerHTML]) {
      expect(place).not.toMatch(whole(secret));
    }
  }
};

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
    expect(where).toBe("/fr/connexion");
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
    expect(host.textContent).toContain("Un code a déjà été demandé");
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
});
