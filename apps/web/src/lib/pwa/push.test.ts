import { describe, expect, it, vi } from "vitest";
import type { PushPort } from "../data/ports";
import {
  disablePush,
  dropPushSubscription,
  enablePush,
  readPushState,
  refreshPush,
  shouldInvite,
  type PushBrowser,
} from "./push";

// 65 bytes starting with 0x04, as a VAPID public key is; fake.
const KEY = Buffer.from([4, ...Array(64).fill(7)]).toString("base64url");
const OTHER = Buffer.from([4, ...Array(64).fill(9)]);
const bytes = (key: string) => new Uint8Array(Buffer.from(key, "base64url")).buffer;

function fakeSubscription(log: string[], key: ArrayBufferLike = bytes(KEY), name = "old") {
  return {
    options: { applicationServerKey: key as ArrayBuffer },
    toJSON: () => ({
      endpoint: `https://push.example.test/${name}`,
      expirationTime: null,
      keys: { p256dh: "p", auth: "a" },
    }),
    unsubscribe: async () => {
      log.push(`unsubscribe:${name}`);
      return true;
    },
  };
}

function fake(
  options: {
    permission?: NotificationPermission;
    answer?: NotificationPermission;
    existing?: ReturnType<typeof fakeSubscription> | null;
    installed?: boolean;
    publicKey?: string | null;
    saveFails?: boolean;
    removeFails?: boolean;
  } = {},
) {
  const log: string[] = [];
  let current = options.existing === undefined ? null : options.existing;
  const registration = {
    pushManager: {
      getSubscription: async () => current,
      subscribe: async (input: {
        userVisibleOnly: boolean;
        applicationServerKey: BufferSource;
      }) => {
        log.push(`subscribe:${input.userVisibleOnly}`);
        current = fakeSubscription(log, bytes(KEY), "new");
        return current;
      },
    },
  };
  const notification = {
    permission: options.permission ?? ("default" as NotificationPermission),
    requestPermission: async () => {
      log.push("permission");
      notification.permission = options.answer ?? "granted";
      return notification.permission;
    },
  };
  const browser: PushBrowser = {
    installed: options.installed ?? true,
    hasPushManager: true,
    notification,
    serviceWorker: {
      register: async (url: string, init?: { scope?: string }) => {
        log.push(`register:${url}:${init?.scope}`);
        return registration;
      },
      ready: Promise.resolve(registration),
      getRegistration: async () => registration,
    },
  };
  const port: PushPort = {
    available: true,
    publicKey: async () => (options.publicKey === undefined ? KEY : options.publicKey),
    save: async (body) => {
      log.push(`save:${body.endpoint}:${Object.keys(body).join(",")}`);
      if (options.saveFails) throw new Error("no");
    },
    remove: async (endpoint) => {
      log.push(`remove:${endpoint}`);
      if (options.removeFails) throw new Error("no");
    },
  };
  return { browser, port, log };
}

const alive = () => true;
const NEW = "https://push.example.test/new:endpoint,keys";
const OLD = "https://push.example.test/old";

describe("readPushState", () => {
  const read = (f: ReturnType<typeof fake>, individual = true) =>
    readPushState(f.browser, f.port, individual).then((s) => s.kind);

  it("says unavailable for a merchant, without the port, without a key or without the APIs", async () => {
    expect(await read(fake(), false)).toBe("unavailable");
    const f = fake();
    expect(await read({ ...f, port: { ...f.port, available: false } })).toBe("unavailable");
    expect(await read(fake({ publicKey: null }))).toBe("unavailable");
    expect(await read({ ...f, browser: { ...f.browser, hasPushManager: false } })).toBe(
      "unavailable",
    );
    expect(await read({ ...f, browser: { ...f.browser, serviceWorker: undefined } })).toBe(
      "unavailable",
    );
  });

  it("says not installed before looking for the APIs an iPhone tab lacks", async () => {
    const f = fake({ installed: false });
    f.browser.hasPushManager = false;
    f.browser.notification = undefined;
    expect(await read(f)).toBe("notInstalled");
  });

  it("says blocked, idle or on", async () => {
    expect(await read(fake({ permission: "denied" }))).toBe("blocked");
    expect(await read(fake())).toBe("idle");
    const on = fake({ permission: "granted", existing: fakeSubscription([]) });
    expect(await read(on)).toBe("on");
    const stale = fake({ permission: "granted", existing: fakeSubscription([], OTHER.buffer) });
    expect(await read(stale)).toBe("idle");
  });

  it("asks for nothing: no permission prompt, no registration", async () => {
    const f = fake();
    await read(f);
    expect(f.log).toEqual([]);
  });
});

describe("enablePush", () => {
  it("asks the permission first, synchronously with the click, then registers and saves", async () => {
    const f = fake();
    const done = enablePush(f.browser, f.port, KEY, alive);
    expect(f.log).toEqual(["permission"]);
    expect(await done).toBe("on");
    expect(f.log).toEqual(["permission", "register:/sw.js:/", "subscribe:true", `save:${NEW}`]);
  });

  it("stops at a refusal or a closed prompt", async () => {
    expect(await enablePush(fake({ answer: "denied" }).browser, fake().port, KEY, alive)).toBe(
      "blocked",
    );
    const f = fake({ answer: "default" });
    expect(await enablePush(f.browser, f.port, KEY, alive)).toBe("idle");
    expect(f.log).toEqual(["permission"]);
  });

  it("unsubscribes locally when the API does not take the subscription", async () => {
    const f = fake({ saveFails: true });
    expect(await enablePush(f.browser, f.port, KEY, alive)).toBe("failed");
    expect(f.log.at(-1)).toBe("unsubscribe:new");
  });

  it("replaces a subscription made with another key, keeps one made with this key", async () => {
    const log: string[] = [];
    const f = fake({ existing: fakeSubscription(log, OTHER.buffer) });
    expect(await enablePush(f.browser, f.port, KEY, alive)).toBe("on");
    expect(log).toEqual(["unsubscribe:old"]);
    expect(f.log).toContain("subscribe:true");

    const same = fake({ existing: fakeSubscription([]) });
    await enablePush(same.browser, same.port, KEY, alive);
    expect(same.log).not.toContain("subscribe:true");
  });

  it("keeps nothing when the session ended meanwhile", async () => {
    const f = fake();
    expect(await enablePush(f.browser, f.port, KEY, () => false)).toBe("failed");
    expect(f.log.at(-1)).toBe("unsubscribe:new");
  });
});

describe("disablePush", () => {
  it("tells the API, then unsubscribes, also when the API call fails", async () => {
    for (const removeFails of [false, true]) {
      const log: string[] = [];
      const f = fake({ existing: fakeSubscription(log), removeFails });
      expect(await disablePush(f.browser, f.port)).toBe("idle");
      expect(f.log).toEqual([`remove:${OLD}`]);
      expect(log).toEqual(["unsubscribe:old"]);
    }
  });

  it("says failed when the browser keeps the subscription", async () => {
    const stuck = { ...fakeSubscription([]), unsubscribe: async () => false };
    const f = fake({ existing: stuck });
    expect(await disablePush(f.browser, f.port)).toBe("failed");
  });
});

describe("refreshPush", () => {
  it("posts an existing granted subscription again", async () => {
    const f = fake({ permission: "granted", existing: fakeSubscription([]) });
    await refreshPush(f.browser, f.port, alive);
    expect(f.log).toEqual([`save:${OLD}:endpoint,keys`]);
  });

  it("replaces one made with another key", async () => {
    const log: string[] = [];
    const f = fake({ permission: "granted", existing: fakeSubscription(log, OTHER.buffer) });
    await refreshPush(f.browser, f.port, alive);
    expect(log).toEqual(["unsubscribe:old"]);
    expect(f.log).toEqual(["subscribe:true", `save:${NEW}`]);
  });

  it("does nothing without a subscription, without the permission or outside the installed app", async () => {
    for (const f of [
      fake({ permission: "granted" }),
      fake({ permission: "default", existing: fakeSubscription([]) }),
      fake({ permission: "granted", existing: fakeSubscription([]), installed: false }),
    ]) {
      await refreshPush(f.browser, f.port, alive);
      expect(f.log).toEqual([]);
    }
  });

  it("is quiet when the API fails", async () => {
    const f = fake({ permission: "granted", existing: fakeSubscription([]), saveFails: true });
    await expect(refreshPush(f.browser, f.port, alive)).resolves.toBeUndefined();
  });

  it("keeps the subscription when the API fails: they were on, they stay on", async () => {
    const log: string[] = [];
    const f = fake({ permission: "granted", existing: fakeSubscription(log), saveFails: true });
    await refreshPush(f.browser, f.port, alive);
    expect(log).toEqual([]);
  });

  it("drops it when the session ended meanwhile, the save answered or not", async () => {
    for (const saveFails of [false, true]) {
      const log: string[] = [];
      const f = fake({ permission: "granted", existing: fakeSubscription(log), saveFails });
      let ended = false;
      const port = {
        ...f.port,
        save: async (s: Parameters<typeof f.port.save>[0]) => {
          ended = true;
          return f.port.save(s);
        },
      };
      await refreshPush(f.browser, port, () => !ended);
      expect(log).toEqual(["unsubscribe:old"]);
    }
  });

  it("never turns them on again after a turn off that came meanwhile", async () => {
    // the same key, and another key (which the refresh replaces)
    for (const key of [bytes(KEY), OTHER.buffer]) {
      let current: ReturnType<typeof fakeSubscription> | null = null;
      const old = fakeSubscription([], key);
      old.unsubscribe = async () => ((current = null), true);
      current = old;
      const f = fake({ permission: "granted" });
      const subscribe = vi.fn();
      const registration = {
        pushManager: { getSubscription: async () => current, subscribe },
      };
      const browser = {
        ...f.browser,
        serviceWorker: { ...f.browser.serviceWorker!, getRegistration: async () => registration },
      } as PushBrowser;
      let answer!: (key: string) => void;
      const port = { ...f.port, publicKey: () => new Promise<string>((ok) => (answer = ok)) };
      const refreshing = refreshPush(browser, port, alive);
      await vi.waitFor(() => expect(answer).toBeDefined());
      expect(await disablePush(browser, port)).toBe("idle");
      answer(KEY);
      await refreshing;
      expect(subscribe).not.toHaveBeenCalled();
      expect(f.log.filter((l) => l.startsWith("save"))).toEqual([]);
    }
  });

  it("leaves them on after a turn off then on that came while it was saving", async () => {
    const log: string[] = [];
    const f = fake({ permission: "granted", existing: fakeSubscription(log) });
    let first = true;
    const port = {
      ...f.port,
      save: async () => {
        if (!first) return;
        first = false;
        await disablePush(f.browser, f.port);
        expect(await enablePush(f.browser, port, KEY, alive)).toBe("on");
      },
    };
    await refreshPush(f.browser, port, alive);
    // the turn off's own, and no other
    expect(log).toEqual(["unsubscribe:old"]);
  });

  it("a turn on that failed does not cancel the turn off before it", async () => {
    const log: string[] = [];
    const f = fake({ permission: "granted", existing: fakeSubscription(log, OTHER.buffer) });
    const manager = (await f.browser.serviceWorker!.getRegistration("/"))!.pushManager!;
    const make = manager.subscribe;
    manager.subscribe = async (input) => {
      manager.subscribe = async () => {
        throw new Error("the browser refuses");
      };
      await disablePush(f.browser, f.port);
      expect(await enablePush(f.browser, f.port, KEY, alive)).toBe("failed");
      const made = await make(input);
      made.unsubscribe = async () => (log.push("unsubscribe:made"), true);
      return made;
    };
    await refreshPush(f.browser, f.port, alive);
    expect(log.at(-1)).toBe("unsubscribe:made");
  });

  it("undoes a new subscription when the turn off came while the browser was making it", async () => {
    const log: string[] = [];
    const f = fake({ permission: "granted", existing: fakeSubscription(log, OTHER.buffer) });
    const registration = await f.browser.serviceWorker!.getRegistration("/");
    const make = registration!.pushManager!.subscribe;
    registration!.pushManager!.subscribe = async (input) => {
      await disablePush(f.browser, f.port);
      const made = await make(input);
      made.unsubscribe = async () => (log.push("unsubscribe:made"), true);
      return made;
    };
    await refreshPush(f.browser, f.port, alive);
    expect(log.at(-1)).toBe("unsubscribe:made");
    expect(f.log.filter((l) => l.startsWith("save"))).toEqual([]);
  });
});

describe("shouldInvite", () => {
  const invite = (f: ReturnType<typeof fake>, postponed = false, individual = true) =>
    shouldInvite(f.browser, f.port, { postponed, individual });

  it("invites an installed app with nothing subscribed, and only then", async () => {
    expect(await invite(fake())).toBe(true);
    expect(await invite(fake(), true)).toBe(false);
    expect(await invite(fake(), false, false)).toBe(false);
    expect(await invite(fake({ installed: false }))).toBe(false);
    expect(await invite(fake({ permission: "denied" }))).toBe(false);
    expect(await invite(fake({ publicKey: null }))).toBe(false);
    expect(await invite(fake({ existing: fakeSubscription([]) }))).toBe(false);
  });
});

describe("dropPushSubscription", () => {
  it("unsubscribes what is there", async () => {
    const log: string[] = [];
    const f = fake({ existing: fakeSubscription(log) });
    await dropPushSubscription(f.browser.serviceWorker);
    expect(log).toEqual(["unsubscribe:old"]);
  });

  it("never throws: no API, no registration, a failing browser", async () => {
    await expect(dropPushSubscription(undefined)).resolves.toBeUndefined();
    const getRegistration = vi.fn().mockResolvedValue(undefined);
    await dropPushSubscription({ getRegistration } as never);
    getRegistration.mockRejectedValue(new Error("no"));
    await expect(dropPushSubscription({ getRegistration } as never)).resolves.toBeUndefined();
  });
});
