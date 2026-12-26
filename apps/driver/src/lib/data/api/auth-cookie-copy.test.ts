import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryVault } from "@fastgo/native/testing";
import { createApiAuth } from "./auth";
import { cookieMark } from "./cookie-mark";
import { createOfflineCopy } from "./offline-copy";
import { DEVICE_ID_KEY } from "../device-id";
import { FIXTURE_MISSIONS } from "../fixtures/missions";

const DEVICE = "11111111-1111-4111-8111-111111111111";
const DRIVER = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const me = {
  driver_id: DRIVER,
  first_name: "Sami",
  on_duty: false,
  manager_phone: null,
  pin_changed_at: null,
};
const session = { driverId: DRIVER, firstName: "Sami", deviceId: DEVICE, managerPhone: null };
const PIN = "4821";

const json = (status: number, data?: unknown) =>
  new Response(data === undefined ? null : JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
const errorBody = (name: string, reason: string) => ({
  error: { code: "X", message: "x", fields: [{ name, reason }], trace_id: "t" },
});
const lost = () => Promise.reject(new TypeError("offline"));

type Handler = (route: string) => Response | Promise<Response>;

/** An installed web app: the cookie transport and a copy. `kept` outlives the app, `server` can be changed between calls. */
function app(handler: Handler, kept = memoryVault()) {
  const server = { handler };
  const copy = createOfflineCopy({
    vault: kept.vault,
    deviceId: () => DEVICE,
    now: () => Date.now(),
    sessionKey: cookieMark.current,
  });
  const auth = createApiAuth({
    fetch: async (request) => server.handler(`${request.method} ${new URL(request.url).pathname}`),
    baseUrl: "http://d.test",
    locale: () => "fr",
    transport: () => "cookie",
    copy,
  });
  return { auth, copy, kept, server };
}
const DUTY = { onDuty: true, since: "2026-12-09T09:00:00.000Z" };
const accepted = [{ ...FIXTURE_MISSIONS[0]!, status: "accepted" as const }];

/** Signed in, one mission kept. */
async function signedIn() {
  const made = app(() => json(201, { ...me, session_token: null }));
  await made.auth.signIn(PIN);
  await made.copy.saveMissions(DRIVER, { duty: DUTY, missions: accepted });
  expect(made.kept.state.stored).not.toBeNull();
  return made;
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(DEVICE_ID_KEY, DEVICE);
});
afterEach(() => vi.restoreAllMocks());

describe("LIV-01 ZC2 the kept list of the installed web app (cookie)", () => {
  it.each([
    ["no answer", lost],
    ["a 503", () => json(503, errorBody("x", "x"))],
  ])("LIV-01 reopened with %s: the session comes from the copy", async (_, answer) => {
    const { kept } = await signedIn();
    const later = app(answer, kept);
    expect(await later.auth.restore()).toEqual(session);
    expect(await later.copy.missions(DRIVER)).toMatchObject({ duty: DUTY });
  });

  it("LIV-01 a lost sign-in answer with a session on the server starts the copy", async () => {
    const made = app((route) => (route.startsWith("POST") ? lost() : json(200, me)));
    expect(await made.auth.signIn(PIN)).toEqual({ ok: true, session });
    expect(await app(lost, made.kept).auth.restore()).toEqual(session);
  });

  it("LIV-01 R103 a sign-in with no network is never answered by the copy: no PIN was checked", async () => {
    const { kept } = await signedIn();
    const later = app(lost, kept);
    expect(await later.auth.signIn("0000")).toEqual({ ok: false, reason: "unavailable" });
    expect(later.auth.currentSession()).toBeNull();
  });

  it.each([
    ["204", () => json(204)],
    ["401", () => json(401, errorBody("x", "x"))],
  ])("LIV-01 wiped at a sign-out answered %s", async (_, answer) => {
    const made = await signedIn();
    made.server.handler = answer;
    expect(await made.auth.signOut()).toEqual({ ok: true });
    expect(made.kept.state.stored).toBeNull();
  });

  it("LIV-01 a sign-out that gets no answer keeps it", async () => {
    const made = await signedIn();
    made.server.handler = lost;
    expect(await made.auth.signOut()).toEqual({ ok: false });
    expect(made.kept.state.stored).not.toBeNull();
  });

  it("LIV-01 wiped at a 401 of the session read", async () => {
    const made = await signedIn();
    made.server.handler = () => json(401, errorBody("x", "x"));
    expect(await made.auth.restore()).toBeNull();
    expect(made.kept.state.stored).toBeNull();
  });

  it("LIV-01 wiped at a 401 of any request of this adapter, the session ending at once", async () => {
    const made = await signedIn();
    let seen: unknown = "not asked";
    made.auth.subscribe(() => (seen = made.auth.currentSession()));
    made.server.handler = () => json(401, errorBody("x", "x"));
    await made.auth.signOut();
    expect(seen).toBeNull();
    expect(made.kept.state.stored).toBeNull();
  });

  it("LIV-01 wiped when the device is unknown to the lookup", async () => {
    const made = await signedIn();
    made.server.handler = () => json(404, errorBody("x", "x"));
    expect(await made.auth.deviceStatus()).toEqual({ known: false });
    expect(made.kept.state.stored).toBeNull();
  });

  it("LIV-01 wiped when the sign-in says the device is unknown", async () => {
    const { kept } = await signedIn();
    const later = app(() => json(404, errorBody("x", "x")), kept);
    await later.auth.signIn(PIN);
    expect(kept.state.stored).toBeNull();
  });

  it("LIV-01 wiped at a new registration", async () => {
    const { kept } = await signedIn();
    const later = app(() => json(201, {}), kept);
    expect(
      await later.auth.registerPhone({ phone: "+21620000000", code: "990011", pin: PIN }),
    ).toEqual({ ok: true });
    expect(kept.state.stored).toBeNull();
  });

  it("LIV-01 wiped when the session read names another driver", async () => {
    const { kept } = await signedIn();
    const later = app(() => json(200, { ...me, driver_id: OTHER }), kept);
    await later.auth.restore();
    expect(await later.copy.missions(DRIVER)).toBeNull();
    expect(kept.state.stored).toBeNull();
  });

  it("LIV-01 kept when the session read names the same driver", async () => {
    const { kept } = await signedIn();
    const later = app(() => json(200, me), kept);
    await later.auth.restore();
    expect(await later.copy.missions(DRIVER)).not.toBeNull();
  });

  it("LIV-01 a wipe that failed opens nothing later, and is done again at the next launch", async () => {
    const made = await signedIn();
    const { clear } = made.kept.vault;
    made.kept.vault.clear = () => Promise.reject(new Error("disk"));
    made.server.handler = () => json(204);
    expect(await made.auth.signOut()).toEqual({ ok: true });
    expect(made.kept.state.stored).not.toBeNull();
    made.kept.vault.clear = clear;
    const later = app(lost, made.kept);
    expect(await later.auth.restore()).toBeNull();
    expect(made.kept.state.stored).toBeNull();
  });

  it("LIV-01 another window signed out, and somebody else in: a read of this window writes nothing back", async () => {
    const made = await signedIn();
    const other = app(() => json(204), made.kept);
    await other.auth.signOut();
    await made.copy.saveMissions(DRIVER, { duty: DUTY, missions: [] });
    expect(made.kept.state.stored).toBeNull();
    other.server.handler = () => json(201, { ...me, driver_id: OTHER, first_name: "Amine" });
    await other.auth.signIn(PIN);
    const theirs = made.kept.state.stored;
    await made.copy.saveMissions(DRIVER, { duty: DUTY, missions: accepted });
    expect(made.kept.state.stored).toEqual(theirs);
  });

  it("LIV-01 another driver signed in in another window: a session read of this one leaves their copy", async () => {
    const made = await signedIn();
    const other = app(() => json(204), made.kept);
    await other.auth.signOut();
    const them = { ...me, driver_id: OTHER, first_name: "Amine" };
    other.server.handler = () => json(201, them);
    await other.auth.signIn(PIN);
    const theirs = made.kept.state.stored;
    made.server.handler = () => json(200, them);
    await made.auth.restore();
    await made.copy.missions(OTHER);
    expect(made.kept.state.stored).toEqual(theirs);
  });

  it("LIV-01 a wipe while the copy is being read: the session does not come back", async () => {
    const { kept } = await signedIn();
    const later = app(
      (route) => (route.includes("/devices/") ? json(404, errorBody("x", "x")) : json(503)),
      kept,
    );
    const { read } = kept.vault;
    let release!: () => void;
    kept.vault.read = async () => {
      const row = await read();
      await new Promise<void>((resolve) => (release = resolve));
      return row;
    };
    const restored = later.auth.restore();
    await vi.waitFor(() => expect(release).toBeDefined());
    const looked = later.auth.deviceStatus();
    await vi.waitFor(() => expect(cookieMark.current()).toBeNull());
    release();
    await looked;
    expect(await restored).toBeNull();
    expect(later.auth.currentSession()).toBeNull();
  });

  it("LIV-01 a sign-in that lands while a wipe runs keeps its own copy", async () => {
    const made = await signedIn();
    const clear = made.kept.vault.clear;
    let release!: () => void;
    made.kept.vault.clear = async () => {
      await new Promise<void>((resolve) => (release = resolve));
      await clear();
    };
    made.server.handler = (route) =>
      route === "DELETE /v1/sessions" ? json(204) : json(201, { ...me, session_token: null });
    const out = made.auth.signOut();
    await vi.waitFor(() => expect(release).toBeDefined());
    const back = made.auth.signIn(PIN);
    await vi.waitFor(() => expect(made.auth.currentSession()).toEqual(session));
    made.kept.vault.clear = clear;
    release();
    await Promise.all([out, back]);
    expect(made.kept.state.stored).not.toBeNull();
  });
});
