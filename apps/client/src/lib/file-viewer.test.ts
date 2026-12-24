import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionToken } from "@fastgo/native/session-token";
import { memoryVault } from "@fastgo/native/testing";
import { createApiAuth } from "@/lib/api/auth";
import { createApiClient, setApiTransport } from "@/lib/api/client";
import { setSession, signOut } from "@/lib/data/session";
import { createAppFetch } from "./app-fetch";
import { clearingFiles, openFile } from "./file-viewer";
import { createClientSession } from "./session";

const native = vi.hoisted(() => ({
  on: true,
  open: vi.fn(async () => {}),
  clear: vi.fn(async () => {}),
}));
vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => native.on },
  registerPlugin: () => ({ open: native.open, clear: native.clear }),
}));

const ORIGIN = "https://api.test";
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const me = {
  account_id: "a1",
  user_id: "a1",
  kind: "customer",
  role: "individual",
  contract: null,
  name: null,
  phone: "+21650000000",
  phone_verified: true,
  locale: "fr",
};

function setup(answers: Response[]) {
  const tokens = clearingFiles(
    createSessionToken({ vault: memoryVault({ token: "tok-1" }).vault }),
  );
  setApiTransport({
    baseUrl: ORIGIN,
    fetch: createAppFetch({ tokens, send: async () => answers.shift()! }),
  });
  return {
    tokens,
    session: createClientSession({ tokens, auth: createApiAuth(createApiClient()) }),
  };
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  setApiTransport(null);
  native.on = true;
  vi.clearAllMocks();
});

const blob = () => {
  const bytes = new Uint8Array([0, 255, 1]);
  return Object.assign(new Blob([bytes], { type: "application/pdf; x=1" }), {
    arrayBuffer: async () => bytes.buffer,
  });
};

describe("APP-04 opened files", () => {
  it("APP-04 gives the plugin the name, the bare type and the exact bytes", async () => {
    await openFile("FG-1.pdf", blob());
    expect(native.open).toHaveBeenCalledWith({
      name: "FG-1.pdf",
      mime: "application/pdf",
      data: btoa(String.fromCharCode(0, 255, 1)),
    });
  });

  it("APP-04 opens nothing when the session ends while the file is read", async () => {
    setSession({
      accountId: "a1",
      userId: "a1",
      role: null,
      kind: "customer",
      contract: null,
      phoneVerified: true,
      maskedPhone: "",
    });
    const opening = openFile("FG-1.pdf", blob());
    signOut();
    await opening;
    expect(native.open).not.toHaveBeenCalled();
  });

  it("APP-04 a sign-out empties the folder", async () => {
    const s = setup([new Response(null, { status: 204 })]);
    await s.session.signOut();
    expect(native.clear).toHaveBeenCalled();
  });

  it("APP-04 a 401 that ends the session empties the folder", async () => {
    const s = setup([json(401, {})]);
    await s.tokens.load();
    expect(native.clear).not.toHaveBeenCalled();
    await createApiClient().GET("/v1/me");
    expect(native.clear).toHaveBeenCalled();
  });

  it("APP-04 another person signing in empties the folder", async () => {
    const s = setup([
      json(201, { session_token: "tok-2", me }),
      new Response(null, { status: 204 }),
    ]);
    await s.tokens.load();
    expect(native.clear).not.toHaveBeenCalled();
    const result = await s.session.signIn("+21650000000", "check-1", "fr");
    expect(result.status).toBe("ok");
    expect(native.clear).toHaveBeenCalled();
  });
});
