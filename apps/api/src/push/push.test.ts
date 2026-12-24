import { createECDH, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, requireVapid } from "../config.ts";
import { isPushEndpoint } from "./endpoint.ts";
import { pushMessage } from "./message.ts";
import { PushService } from "./push.service.ts";
import { WebPushSender } from "./sender.ts";

// FE-13 (#177): the parts of web push that need no database. Keys are made here: none is in the repository.
const pair = () => {
  const e = createECDH("prime256v1");
  e.generateKeys();
  return {
    publicKey: e.getPublicKey().toString("base64url"),
    // node drops the leading zeros of a key (1 key in 256), and web-push refuses one that is not 32 bytes long
    privateKey: Buffer.concat([Buffer.alloc(32), e.getPrivateKey()])
      .subarray(-32)
      .toString("base64url"),
  };
};

describe("FE-13 the push services an endpoint may name (the worker posts there)", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/abc",
    "https://db5p.notify.windows.com/w/?token=abc",
  ])("takes %s", (url) => expect(isPushEndpoint(url)).toBe(true));

  it.each([
    "http://fcm.googleapis.com/x",
    "https://fcm.googleapis.com:443/x",
    "https://fcm.googleapis.com:8443/x",
    "https://user@fcm.googleapis.com/x",
    "https://fcm.googleapis.com@evil.test/x",
    "https://evil.test\\@fcm.googleapis.com/x",
    "https://fcm.googleapis.com.evil.test/x",
    "https://fcm.googleapis.com./x",
    "https://xfcm.googleapis.com/x",
    "https://a.fcm.googleapis.com/x",
    "https://push.apple.com/x",
    "https://evilpush.apple.com/x",
    "https://.notify.windows.com/x",
    "https://localhost/x",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https:/fcm.googleapis.com/x",
    "not a url",
  ])("refuses %s", (url) => expect(isPushEndpoint(url)).toBe(false));
});

describe("FE-13 the message (push-message.example.json)", () => {
  const example = JSON.parse(
    readFileSync(
      new URL("../../../../packages/contract/push-message.example.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, string>;

  it("T02 is exactly the example for a departure in French", () => {
    expect(pushMessage("fr", "departure", "in_transit", "FG-7K2M-4821")).toEqual(example);
  });

  it("R904 follows the account's language, with the direction; a partial delivery has its own text", () => {
    const ar = pushMessage("ar", "arrived", "in_transit", "FG-7K2M-4821");
    expect([ar.lang, ar.dir, ar.tag]).toEqual(["ar", "rtl", "FG-7K2M-4821:arrived"]);
    expect(ar.url).toBe("/ar/compte/commandes/FG-7K2M-4821");
    expect(ar.body).toContain("FG-7K2M-4821");
    const full = pushMessage("en", "delivered", "delivered", "FG-7K2M-4821");
    const partial = pushMessage("en", "delivered", "partially_delivered", "FG-7K2M-4821");
    expect(partial.title).not.toBe(full.title);
    expect(partial.tag).toBe("FG-7K2M-4821:delivered");
    expect(pushMessage("xx", "departure", "in_transit", "FG-7K2M-4821").lang).toBe("fr");
  });
});

describe("FE-13 the VAPID settings: all or none", () => {
  const k = pair();
  const all = {
    VAPID_PUBLIC_KEY: k.publicKey,
    VAPID_PRIVATE_KEY: k.privateKey,
    VAPID_SUBJECT: "mailto:ops@example.test",
  };

  it("none (compose passes empty strings): push is off", () => {
    const config = loadConfig({ VAPID_PUBLIC_KEY: "", VAPID_PRIVATE_KEY: "", VAPID_SUBJECT: "" });
    expect(config.vapid.publicKey).toBeUndefined();
    expect(requireVapid(config)).toBeUndefined();
  });

  it("the api process needs the public key only", () => {
    expect(loadConfig({ VAPID_PUBLIC_KEY: k.publicKey }).vapid.publicKey).toBe(k.publicKey);
  });

  it("the worker takes the three", () => {
    expect(requireVapid(loadConfig(all))).toEqual({
      ...k,
      subject: "mailto:ops@example.test",
    });
    expect(
      requireVapid(loadConfig({ ...all, VAPID_SUBJECT: "https://example.test" })),
    ).toBeDefined();
  });

  it.each(["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"])(
    "the worker refuses to start without %s when another is set",
    (name) => {
      expect(() => requireVapid(loadConfig({ ...all, [name]: "" }))).toThrow(/VAPID/);
    },
  );

  it("refuses a pair that does not match, a key that is not one, and a subject that is neither mailto: nor https:", () => {
    expect(() => loadConfig({ ...all, VAPID_PRIVATE_KEY: pair().privateKey })).toThrow(/VAPID/);
    expect(() => loadConfig({ VAPID_PUBLIC_KEY: randomBytes(65).toString("base64url") })).toThrow(
      /VAPID_PUBLIC_KEY/,
    );
    expect(() => loadConfig({ ...all, VAPID_PRIVATE_KEY: "short" })).toThrow(/VAPID/);
    expect(() => loadConfig({ ...all, VAPID_SUBJECT: "http://example.test" })).toThrow(
      /VAPID_SUBJECT/,
    );
  });
});

describe("FE-13 the sender: outcomes, no redirect, a timeout", () => {
  let server: Server;
  let base = "";
  let answer = 201;
  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      if (answer === 0) return; // never answers
      if (req.url === "/elsewhere") return void res.writeHead(201).end();
      res.writeHead(answer, answer === 302 ? { location: "/elsewhere" } : {}).end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const browser = createECDH("prime256v1");
  browser.generateKeys();
  const message = {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    keys: {
      p256dh: browser.getPublicKey().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    },
    payload: "{}",
    ttl: 60,
  };
  const sender = new WebPushSender(
    { ...pair(), subject: "mailto:ops@example.test" },
    (_url, init) => fetch(`${base}/push`, init),
    300,
  );

  it.each([
    [201, "sent"],
    [404, "gone"],
    [410, "gone"],
    [500, "failed"],
    [429, "failed"],
    [302, "failed"],
  ])("HTTP %s is %s", async (status, outcome) => {
    answer = status;
    expect((await sender.send(message)).outcome).toBe(outcome);
  });

  it("a push service that never answers is a failure after the timeout", async () => {
    answer = 0;
    expect(await sender.send(message)).toEqual({ outcome: "failed", status: 0 });
  });

  it("an endpoint outside the list is never called", async () => {
    let called = false;
    const strict = new WebPushSender({ ...pair(), subject: "mailto:ops@example.test" }, () => {
      called = true;
      return Promise.reject(new Error("no"));
    });
    expect((await strict.send({ ...message, endpoint: "https://10.0.0.1/x" })).outcome).toBe(
      "gone",
    );
    expect(called).toBe(false);
  });
});

describe("FE-13 the service", () => {
  const actor = { accountId: "a", userId: "a", role: "individual" } as never;
  const subscription = {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    keys: { p256dh: "p", auth: "a" },
  };
  const port = (save: () => Promise<void>) => ({
    save,
    saveDevice: save,
    remove: () => Promise.resolve(),
  });

  it("push off: no key, a 503 and nothing stored; a browser can still be forgotten", async () => {
    let saved = false;
    const off = new PushService({
      port: port(() => {
        saved = true;
        return Promise.resolve();
      }),
    });
    expect(off.settings()).toEqual({ public_key: null });
    await expect(off.subscribe(actor, subscription)).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
    await expect(off.unsubscribe(actor, subscription.endpoint)).resolves.toBeUndefined();
    expect(saved).toBe(false);
  });

  it("an account closed meanwhile (42501) is a 403", async () => {
    const closed = new PushService({
      publicKey: "k",
      port: port(() =>
        Promise.reject(
          new Error("Failed query", { cause: Object.assign(new Error("x"), { code: "42501" }) }),
        ),
      ),
    });
    await expect(closed.subscribe(actor, subscription)).rejects.toMatchObject({
      code: "ACCESS_DENIED",
    });
  });

  it("APP-04 the app's push off: not available, a 503 and nothing stored; a device can still be forgotten", async () => {
    let saved = false;
    const off = new PushService({
      publicKey: "k",
      port: port(() => {
        saved = true;
        return Promise.resolve();
      }),
    });
    expect(off.appSettings()).toEqual({ available: false });
    await expect(off.registerDevice(actor, "fid-AAAAAAAAAAAAAAAAAA")).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
    await expect(off.unsubscribe(actor, "fid-AAAAAAAAAAAAAAAAAA")).resolves.toBeUndefined();
    expect(saved).toBe(false);
  });
});
