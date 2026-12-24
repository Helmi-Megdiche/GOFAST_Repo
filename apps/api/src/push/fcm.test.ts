import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { loadConfig, requireFcm } from "../config.ts";
import { FcmSender } from "./fcm.ts";

// APP-04: the Android app's push through FCM HTTP v1. The keys are made here: none is in the repository.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const account = {
  projectId: "gofast-test",
  clientEmail: "push@gofast-test.iam.gserviceaccount.com",
  privateKey: pem,
};
const SEND = "https://fcm.googleapis.com/v1/projects/gofast-test/messages:send";
const OAUTH = "https://oauth2.googleapis.com/token";

const message = {
  token: "fid-AAAAAAAAAAAAAAAAAA",
  data: { title: "T", body: "B", tag: "FG-1:arrived", url: "/fr", lang: "fr", dir: "ltr" },
  ttl: 90,
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const unregistered = {
  error: {
    status: "NOT_FOUND",
    details: [
      { "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" },
    ],
  },
};

function fake(answers: (() => Response)[] = []) {
  const calls: { url: string; init: RequestInit }[] = [];
  let tokens = 0;
  const transport = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url === OAUTH) return json(200, { access_token: `at-${++tokens}`, expires_in: 3600 });
    return answers.shift()?.() ?? json(200, { name: "projects/gofast-test/messages/1" });
  });
  let time = 1_800_000_000_000;
  const sender = new FcmSender(account, transport, 100, () => time);
  return { sender, calls, pass: (s: number) => (time += s * 1000) };
}
const bearer = (init: RequestInit) => (init.headers as Record<string, string>).authorization;
const sends = (f: ReturnType<typeof fake>) => f.calls.filter((c) => c.url === SEND);
const oauths = (f: ReturnType<typeof fake>) => f.calls.filter((c) => c.url === OAUTH);

describe("APP-04 the FCM sender", () => {
  it("signs a service account JWT with RS256 and sends a data-only, high priority message by installation id", async () => {
    const f = fake();
    expect(await f.sender.send(message)).toEqual({ outcome: "sent", status: 200 });
    const form = new URLSearchParams(String(oauths(f)[0]!.init.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [head, claims, signature] = form.get("assertion")!.split(".");
    const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    expect(read(head!)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(read(claims!)).toEqual({
      iss: account.clientEmail,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: OAUTH,
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    });
    const verify = createVerify("RSA-SHA256").update(`${head}.${claims}`);
    expect(verify.verify(publicKey, Buffer.from(signature!, "base64url"))).toBe(true);
    const [sent] = sends(f);
    expect(bearer(sent!.init)).toBe("Bearer at-1");
    expect(JSON.parse(String(sent!.init.body))).toEqual({
      message: {
        fid: message.token,
        data: message.data,
        android: { priority: "HIGH", ttl: "90s" },
      },
    });
    for (const c of f.calls) expect(c.init.redirect).toBe("error");
  });

  it("keeps the access token until 5 minutes before its end, also for sends at once", async () => {
    const f = fake();
    await Promise.all([f.sender.send(message), f.sender.send(message)]);
    f.pass(3299);
    await f.sender.send(message);
    expect(oauths(f)).toHaveLength(1);
    f.pass(2);
    await f.sender.send(message);
    expect(oauths(f)).toHaveLength(2);
    expect(bearer(sends(f).at(-1)!.init)).toBe("Bearer at-2");
  });

  it("takes a new access token once after a 401, not twice", async () => {
    const once = fake([() => json(401, {})]);
    expect((await once.sender.send(message)).outcome).toBe("sent");
    expect(sends(once).map((c) => bearer(c.init))).toEqual(["Bearer at-1", "Bearer at-2"]);
    const twice = fake([() => json(401, {}), () => json(401, {})]);
    expect(await twice.sender.send(message)).toEqual({ outcome: "failed", status: 401 });
    expect(sends(twice)).toHaveLength(2);
  });

  it("is gone on 404 UNREGISTERED only", async () => {
    const gone = fake([() => json(404, unregistered)]);
    expect(await gone.sender.send(message)).toEqual({ outcome: "gone", status: 404 });
    for (const [status, body] of [
      [404, {}],
      [400, { error: { status: "INVALID_ARGUMENT" } }],
      [403, {}],
      [429, {}],
      [500, {}],
    ] as const)
      expect(await fake([() => json(status, body)]).sender.send(message)).toEqual({
        outcome: "failed",
        status,
      });
  });

  it("fails without throwing when Google does not answer, or gives no token", async () => {
    const never = new FcmSender(
      account,
      (_url, init) =>
        new Promise((_, no) => init.signal!.addEventListener("abort", () => no(new Error("x")))),
      50,
    );
    expect(await never.send(message)).toEqual({ outcome: "failed", status: 0 });
    const refused = new FcmSender(account, () => Promise.resolve(json(400, {})), 50);
    expect(await refused.send(message)).toEqual({ outcome: "failed", status: 400 });
  });
});

describe("APP-04 the FCM settings: all three or none", () => {
  const all = {
    FCM_PROJECT_ID: account.projectId,
    FCM_CLIENT_EMAIL: account.clientEmail,
    FCM_PRIVATE_KEY: pem,
  };

  it("none (compose passes empty strings) is off", () => {
    const empty = { FCM_PROJECT_ID: "", FCM_CLIENT_EMAIL: "", FCM_PRIVATE_KEY: "" };
    expect(requireFcm(loadConfig(empty))).toBeUndefined();
  });

  it("takes the key with real or written line breaks", () => {
    expect(requireFcm(loadConfig(all))).toEqual(account);
    expect(
      requireFcm(loadConfig({ ...all, FCM_PRIVATE_KEY: pem.replaceAll("\n", "\\n") })),
    ).toEqual(account);
  });

  it("the api needs the project id only", () => {
    expect(loadConfig({ FCM_PROJECT_ID: account.projectId }).fcm.projectId).toBe("gofast-test");
  });

  it.each(Object.keys(all))(
    "the worker refuses to start without %s when another is set",
    (name) => {
      expect(() => requireFcm(loadConfig({ ...all, [name]: "" }))).toThrow(/FCM_/);
    },
  );

  it("refuses a key that is not an RSA private key and a project id that is not one, without quoting them", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    for (const bad of ["not-a-key-secret", ec]) {
      expect(() => loadConfig({ ...all, FCM_PRIVATE_KEY: bad })).toThrow(/FCM_PRIVATE_KEY/);
      expect(() => loadConfig({ ...all, FCM_PRIVATE_KEY: bad })).not.toThrow(/secret|BEGIN/);
    }
    expect(() => loadConfig({ ...all, FCM_PROJECT_ID: "a/b" })).toThrow(/FCM_PROJECT_ID/);
  });
});
