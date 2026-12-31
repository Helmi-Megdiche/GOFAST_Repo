import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});
const cookieIn = async (env: string) => {
  vi.stubEnv("NODE_ENV", env);
  vi.resetModules();
  return (await import("./routing")).routing.localeCookie;
};

describe("SEC5 the language cookie", () => {
  it("SEC5 is Secure in a production build", async () => {
    expect(await cookieIn("production")).toEqual({ secure: true });
  });

  it("SEC5 has no such attribute in next dev, not even a false one, which next-intl would write", async () => {
    expect(await cookieIn("development")).toBeUndefined();
  });
});
