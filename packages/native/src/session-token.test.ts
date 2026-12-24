import { Capacitor } from "@capacitor/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKeystoreVault, createSessionToken, type TokenVault } from "./session-token";
import { memoryVault } from "./fake-vault";

const plugin = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), remove: vi.fn() }));
vi.mock("@capgo/capacitor-secure-storage", () => ({ SecureStorage: plugin }));

const DEVICE = "11111111-1111-4111-8111-111111111111";
const stored = { token: "tok-1", deviceId: DEVICE };
const make = (vault: TokenVault) => createSessionToken({ vault, deviceId: () => DEVICE });

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
  plugin.get.mockReset();
  plugin.set.mockReset();
  plugin.remove.mockReset();
  localStorage.clear();
});

describe("LIV-01 A1b session token", () => {
  it("LIV-01 A1b reads a stored token of this device, once", async () => {
    const { vault } = memoryVault(stored);
    const read = vi.spyOn(vault, "read");
    const tokens = make(vault);
    expect(tokens.current()).toBeNull();
    await Promise.all([tokens.load(), tokens.load()]);
    await tokens.load();
    expect(tokens.current()).toBe("tok-1");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each<[string, unknown]>([
    ["another device id", { token: "tok-1", deviceId: "other" }],
    ["an empty token", { token: "", deviceId: DEVICE }],
    ["no device id", { token: "tok-1" }],
    ["a string", "tok-1"],
    ["a number token", { token: 4, deviceId: DEVICE }],
  ])("LIV-01 A1b wipes %s", async (_name, value) => {
    const { vault, state } = memoryVault(value);
    const tokens = make(vault);
    await tokens.load();
    expect(tokens.current()).toBeNull();
    expect(state.stored).toBeNull();
  });

  it("LIV-01 A1b wipes a value that cannot be read (undecryptable)", async () => {
    const { vault, state } = memoryVault(stored);
    vault.read = async () => {
      throw new Error("AEADBadTagException");
    };
    const tokens = make(vault);
    await expect(tokens.load()).resolves.toBeUndefined();
    expect(tokens.current()).toBeNull();
    expect(state.stored).toBeNull();
  });

  it("LIV-01 A1b set and clear change the memory at once; writes run in call order", async () => {
    const { vault, state } = memoryVault();
    const gate = deferred();
    const write = vault.write;
    vault.write = async (value) => {
      await gate.promise;
      await write(value);
    };
    const tokens = make(vault);
    const first = tokens.set("tok-1");
    expect(tokens.current()).toBe("tok-1");
    const second = tokens.clear();
    expect(tokens.current()).toBeNull();
    gate.resolve();
    await Promise.all([first, second]);
    expect(state.stored).toBeNull();
  });

  it("LIV-01 A1b a failed write keeps the token in memory only and removes the older value", async () => {
    const { vault, state } = memoryVault(stored);
    vault.write = async () => {
      throw new Error("keystore");
    };
    const tokens = make(vault);
    await expect(tokens.set("tok-2")).resolves.toBeUndefined();
    expect(tokens.current()).toBe("tok-2");
    expect(state.stored).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it.each(["load", "set", "clear"] as const)(
    "LIV-01 A1b a failed clear is retried at the next %s and never throws",
    async (next) => {
      const { vault, state } = memoryVault(stored);
      const clear = vault.clear;
      let fail = true;
      vault.clear = vi.fn(async () => {
        if (fail) throw new Error("keystore");
        await clear();
      });
      const tokens = make(vault);
      await expect(tokens.clear()).resolves.toBeUndefined();
      expect(state.stored).toEqual(stored);
      fail = false;
      if (next === "load") await tokens.load();
      else if (next === "set") await tokens.set("tok-2");
      else await tokens.clear();
      expect(state.stored).toEqual(next === "set" ? { token: "tok-2", deviceId: DEVICE } : null);
      expect(tokens.current()).toBe(next === "set" ? "tok-2" : null);
    },
  );

  it.each(["set", "clear"] as const)(
    "LIV-01 A1b a load still running does not overwrite %s",
    async (action) => {
      const { vault, state } = memoryVault(stored);
      const gate = deferred();
      vault.read = async () => {
        await gate.promise;
        return stored;
      };
      const tokens = make(vault);
      const loading = tokens.load();
      const done = action === "set" ? tokens.set("tok-2") : tokens.clear();
      gate.resolve();
      await Promise.all([loading, done]);
      expect(tokens.current()).toBe(action === "set" ? "tok-2" : null);
      expect(state.stored).toEqual(action === "set" ? { token: "tok-2", deviceId: DEVICE } : null);
    },
  );
});

describe("APP-01 a token with no device binding", () => {
  it("APP-01 is stored alone and read back", async () => {
    const { vault, state } = memoryVault();
    await createSessionToken({ vault }).set("tok-9");
    expect(state.stored).toEqual({ token: "tok-9" });
    const next = createSessionToken({ vault });
    await next.load();
    expect(next.current()).toBe("tok-9");
  });

  it.each<[string, unknown]>([
    ["an empty token", { token: "" }],
    ["a string", "tok-1"],
  ])("APP-01 wipes %s", async (_name, value) => {
    const { vault, state } = memoryVault(value);
    const tokens = createSessionToken({ vault });
    await tokens.load();
    expect(tokens.current()).toBeNull();
    expect(state.stored).toBeNull();
  });
});

describe("LIV-01 A1b keystore vault", () => {
  it("LIV-01 A1b refuses outside the native app and writes nothing (the web plugin uses localStorage)", async () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(false);
    const vault = createKeystoreVault({ prefix: "gofast.test." });
    await expect(vault.write(stored)).rejects.toThrow();
    await expect(vault.read()).rejects.toThrow();
    await expect(vault.clear()).rejects.toThrow();
    expect(plugin.set).not.toHaveBeenCalled();
    expect(plugin.get).not.toHaveBeenCalled();
    expect(plugin.remove).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it("LIV-01 A1b keeps one key under its own prefix", async () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    plugin.get.mockResolvedValue({ value: JSON.stringify(stored) });
    const vault = createKeystoreVault({ prefix: "gofast.test." });
    const at = { key: "session", prefix: "gofast.test." };
    await vault.write(stored);
    expect(plugin.set).toHaveBeenCalledWith({ ...at, value: JSON.stringify(stored) });
    expect(await vault.read()).toEqual(stored);
    expect(plugin.get).toHaveBeenCalledWith(at);
    await vault.clear();
    expect(plugin.remove).toHaveBeenCalledWith(at);
    plugin.get.mockResolvedValue({ value: null });
    expect(await vault.read()).toBeNull();
  });
});
