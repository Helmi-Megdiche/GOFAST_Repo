import { describe, expect, it, vi } from "vitest";
import { createAppPush, endingPush, tappedTarget, type AppPush, type PushPlugin } from "./push";
import type { PushDeviceApi } from "./push-device-api";

type State = Awaited<ReturnType<PushPlugin["state"]>>;

/** A phone and a server that keep what they are told. */
function fake(over: Partial<State> = {}) {
  const state: State = { available: true, permission: "granted", on: false, ...over };
  const server: string[] = [];
  const phone: { id: string | null } = { id: null };
  const plugin = {
    state: vi.fn(async () => ({ ...state })),
    // As PushPlugin.java: nothing shows before `confirm`, and `disable` forgets the id.
    enable: vi.fn<PushPlugin["enable"]>(async () => {
      phone.id = "fid-1";
      return { token: "fid-1" };
    }),
    confirm: vi.fn<PushPlugin["confirm"]>(async ({ token }) => {
      if (token === phone.id) state.on = true;
      return { on: token === phone.id };
    }),
    disable: vi.fn(async () => {
      phone.id = null;
      state.on = false;
    }),
    opened: vi.fn(async () => ({})),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  } satisfies PushPlugin;
  const api = {
    available: vi.fn(async () => true),
    register: vi.fn<PushDeviceApi["register"]>(async (t) => void server.push(t)),
    remove: vi.fn<PushDeviceApi["remove"]>(async (t) => void server.splice(server.indexOf(t), 1)),
  } satisfies PushDeviceApi;
  return { state, server, phone, plugin, api, push: createAppPush({ plugin, api: () => api }) };
}
function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe("APP-04 the app's notifications", () => {
  it("APP-04 is unavailable in a browser, in a build without Firebase and when the server's push is off", async () => {
    const browser = createAppPush({ plugin: null, api: () => fake().api });
    expect(await browser.read()).toBe("unavailable");
    expect(await fake({ available: false }).push.read()).toBe("unavailable");
    const off = fake();
    off.api.available.mockResolvedValue(false);
    expect(await off.push.read()).toBe("unavailable");
  });

  it("APP-04 reads blocked, idle and on from the phone", async () => {
    expect(await fake({ permission: "denied" }).push.read()).toBe("blocked");
    expect(await fake({ permission: "prompt" }).push.read()).toBe("idle");
    expect(await fake().push.read()).toBe("idle");
    expect(await fake({ on: true }).push.read()).toBe("on");
  });

  it("APP-04 turns on with the channel, the token and the server; off forgets both", async () => {
    const f = fake();
    expect(await f.push.turnOn("Notifications")).toBe("on");
    expect(f.plugin.enable).toHaveBeenCalledWith({ channelName: "Notifications" });
    expect(f.server).toEqual(["fid-1"]);
    await f.push.turnOff();
    expect([f.state.on, f.server]).toEqual([false, []]);
  });

  it("APP-04 a refused permission is blocked; a failed POST turns the phone's side off again", async () => {
    const refused = fake();
    refused.plugin.enable.mockRejectedValue(Object.assign(new Error("no"), { code: "DENIED" }));
    expect(await refused.push.turnOn("n")).toBe("blocked");
    expect(refused.server).toEqual([]);
    const failing = fake();
    failing.api.register.mockRejectedValue(new Error("500"));
    expect(await failing.push.turnOn("n")).toBe("failed");
    expect(failing.state.on).toBe(false);
  });

  it("APP-04 a token that arrives after a sign-out leaves it off and is not sent", async () => {
    const f = fake();
    const token = held<{ token: string }>();
    f.plugin.enable.mockImplementation(() => token.promise);
    const turning = f.push.turnOn("n");
    await f.push.end();
    token.resolve({ token: "fid-late" });
    expect(await turning).toBe("idle");
    expect(f.state.on).toBe(false);
    expect(f.api.register).not.toHaveBeenCalled();
  });

  it("APP-04 a POST answered after a sign-out leaves it off, also for the refresh at start", async () => {
    for (const act of [(p: AppPush) => p.turnOn("n"), (p: AppPush) => p.start(true, "n")]) {
      const f = fake({ on: true });
      const answer = held<void>();
      f.api.register.mockImplementation(() => answer.promise);
      const running = act(f.push);
      await vi.waitFor(() => expect(f.api.register).toHaveBeenCalled());
      await f.push.end();
      // Even if the phone still knew the id.
      f.phone.id = "fid-1";
      answer.resolve();
      await running;
      expect(f.state.on).toBe(false);
    }
  });

  it("APP-04 a session that ends while the start reads the phone's state stays off", async () => {
    const f = fake({ on: true });
    const state = held<State>();
    f.plugin.state.mockImplementation(() => state.promise);
    const starting = f.push.start(true, "n");
    await f.push.end();
    state.resolve({ available: true, permission: "granted", on: true });
    await starting;
    expect(f.plugin.enable).not.toHaveBeenCalled();
    expect(f.state.on).toBe(false);
  });

  it("APP-04 shows nothing until the server holds the token for this person", async () => {
    const f = fake();
    const answer = held<void>();
    f.api.register.mockImplementation(() => answer.promise);
    const turning = f.push.turnOn("n");
    await vi.waitFor(() => expect(f.api.register).toHaveBeenCalled());
    expect(f.state.on).toBe(false);
    answer.resolve();
    expect(await turning).toBe("on");
    expect(f.state.on).toBe(true);
  });

  it("APP-04 a second turn on replaces the first, which turns nothing off", async () => {
    const f = fake();
    let reject!: (cause: Error) => void;
    f.plugin.enable.mockImplementationOnce(() => new Promise((_, no) => (reject = no)));
    const first = f.push.turnOn("n");
    const second = f.push.turnOn("n");
    reject(new Error("replaced"));
    expect([await first, await second]).toEqual(["idle", "on"]);
    expect(f.state.on).toBe(true);
  });

  it("APP-04 at start sends the token again only for a signed-in person who has it on", async () => {
    const on = fake({ on: true });
    await on.push.start(true, "n");
    expect(on.server).toEqual(["fid-1"]);
    for (const f of [fake(), fake({ on: true, permission: "denied" })]) {
      await f.push.start(true, "n");
      expect(f.plugin.enable).not.toHaveBeenCalled();
    }
    const signedOut = fake({ on: true });
    await signedOut.push.start(false, "n");
    expect([signedOut.state.on, signedOut.server]).toEqual([false, []]);
  });

  it("APP-04 every set and clear of the token ends it", async () => {
    const calls: string[] = [];
    const tokens = endingPush(
      {
        load: async () => {},
        current: () => null,
        set: async () => void calls.push("set"),
        clear: async () => void calls.push("clear"),
      },
      () => ({ end: async () => void calls.push("end") }) as unknown as AppPush,
    );
    await tokens.set("t");
    await tokens.clear();
    expect(calls).toEqual(["end", "set", "end", "clear"]);
  });
});

describe("APP-04 a tapped notification", () => {
  const order = "/ar/compte/commandes/FG-7K4M-2QXP";

  it("APP-04 opens the order's page, through the sign-in when signed out", () => {
    expect(tappedTarget(order, "fr", true)).toBe(order);
    expect(tappedTarget(order, "fr", false)).toBe(
      "/ar/connexion?next=%2Fcompte%2Fcommandes%2FFG-7K4M-2QXP",
    );
  });

  it.each([
    "/fr/compte/commandes/fg-7k4m-2qxp",
    "/fr/compte/commandes/FG-7K4M",
    "/fr/compte/commandes/FG-7K4M-2QXP/",
    "/fr/compte/commandes/FG-7K4M-2QXP?x=1",
    "/de/compte/commandes/FG-7K4M-2QXP",
    "https://evil.test/fr/compte/commandes/FG-7K4M-2QXP",
    "//evil.test",
    "",
  ])("APP-04 goes home for %j", (path) => {
    expect(tappedTarget(path, "fr", true)).toBe("/fr");
  });
});
