import { afterEach, describe, expect, it, vi } from "vitest";
import { STORE_TIMEOUT_MS } from "../../idb";
import { createWebVault, type VaultBackend } from "./web-vault";

const memory = () => {
  const rows = new Map<string, unknown>();
  const backend: VaultBackend = {
    get: async (key) => rows.get(key),
    put: async (key, value) => void rows.set(key, value),
    delete: async (key) => void rows.delete(key),
  };
  return { rows, backend };
};
const value = { token: "{}", deviceId: "d" };

afterEach(() => vi.useRealTimers());

describe("LIV-01 ZC2 the vault of the web app", () => {
  it("LIV-01 writes, reads back and clears", async () => {
    const vault = createWebVault(memory().backend);
    expect(await vault.read()).toBeNull();
    await vault.write(value);
    expect(await vault.read()).toEqual(value);
    await vault.clear();
    expect(await vault.read()).toBeNull();
  });

  it.each([4, {}, { token: 4 }])("LIV-01 a damaged row %j reads as nothing", async (row) => {
    const { rows, backend } = memory();
    rows.set("copy", row);
    expect(await createWebVault(backend).read()).toBeNull();
  });

  it("LIV-01 a store that does not answer fails after the time limit", async () => {
    vi.useFakeTimers();
    const silent = () => new Promise<never>(() => {});
    const vault = createWebVault({ get: silent, put: silent, delete: silent });
    const failed = Promise.all([
      expect(vault.read()).rejects.toThrow(),
      expect(vault.write(value)).rejects.toThrow(),
      expect(vault.clear()).rejects.toThrow(),
    ]);
    await vi.advanceTimersByTimeAsync(STORE_TIMEOUT_MS);
    await failed;
  });
});
