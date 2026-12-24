import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryStorage } from "../storage";
import {
  adoptSession,
  clearSessionCopy,
  expireSession,
  setSession,
  signOut,
  type Session,
} from "./session";

const drop = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../pwa/push", () => ({ dropPushSubscription: drop }));

const person = (id: string, over: Partial<Session> = {}): Session => ({
  accountId: id,
  userId: id,
  role: null,
  kind: "customer",
  contract: null,
  phoneVerified: true,
  maskedPhone: "",
  ...over,
});

describe("a session that ends takes this browser's notifications with it (IP02)", () => {
  beforeEach(() => {
    useMemoryStorage();
    drop.mockClear();
  });

  it.each([
    ["sign-out", signOut],
    ["a deliberate end", clearSessionCopy],
    ["a 401", expireSession],
  ])("%s", (_name, end) => {
    setSession(person("a"));
    end();
    expect(drop).toHaveBeenCalledTimes(1);
  });

  it("another person taking the session drops them; the same person keeps them", () => {
    setSession(person("a"));
    adoptSession(person("a"));
    expect(drop).not.toHaveBeenCalled();
    adoptSession(person("b"));
    expect(drop).toHaveBeenCalledTimes(1);
    adoptSession(person("m", { kind: "merchant", role: "admin" }));
    expect(drop).toHaveBeenCalledTimes(2);
  });
});
