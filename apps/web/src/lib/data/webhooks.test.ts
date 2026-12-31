import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import { findTeamMemberByPhone, sessionForMember } from "./accounts";
import { readTable } from "./mock-db";
import type { Session } from "./session";
import {
  MAX_WEBHOOKS,
  WEBHOOKS_TABLE,
  createWebhook,
  deleteWebhook,
  listWebhooks,
} from "./webhooks";

/** PRO-07 (P08, EX13): the mock refuses what the API refuses and never keeps a secret. */

const sessionOf = (phone: string): Session => sessionForMember(findTeamMemberByPhone(phone)!)!;
const ADMIN = "+21671000011";
const USER = "+21671000012";
const INPUT = { url: "https://nouveau.example/gofast", mode: "test" } as const;

beforeEach(() => useMemoryStorage());

describe("mock webhooks", () => {
  it("PRO-07 EX13: the secret is returned once and never stored", () => {
    const result = createWebhook(sessionOf(ADMIN), INPUT);
    if (result.status !== "ok") throw new Error(result.status);
    const { webhook, secret } = result.value;
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(webhook).toMatchObject({ ...INPUT, lastDelivery: null });
    expect(JSON.stringify(readTable(WEBHOOKS_TABLE))).not.toContain(secret.slice(6));
    expect(JSON.stringify(listWebhooks(sessionOf(ADMIN)))).not.toContain(secret.slice(6));
  });

  it("PRO-07 EX13: a user reads the webhooks and writes nothing", () => {
    const user = sessionOf(USER);
    expect(listWebhooks(user)).toHaveLength(3);
    expect(createWebhook(user, INPUT)).toEqual({ status: "forbidden" });
    expect(deleteWebhook(user, "webhook-shop")).toEqual({ status: "forbidden" });
    expect(createWebhook({ ...user, role: "admin" }, INPUT)).toEqual({ status: "forbidden" });
  });

  it("PRO-07 EX13: only a public https address with a domain name is taken", () => {
    const admin = sessionOf(ADMIN);
    const add = (url: string) => createWebhook(admin, { url, mode: "test" }).status;
    expect(add("http://boutique.example")).toBe("invalid");
    expect(add("https://")).toBe("invalid");
    expect(add(`https://boutique.example/${"a".repeat(500)}`)).toBe("invalid");
    for (const url of [
      "https://127.0.0.1/x",
      "https://localhost/x",
      "https://serveur.local/x",
      "https://boutique.example:8443/x",
      "https://nom:passe@boutique.example/x",
      "https://boutique.example/x#y",
    ]) {
      expect(add(url), url).toBe("urlNotAllowed");
    }
  });

  it("SEC3 R104 PRO-07: no live webhook before the contract is approved, a test one at any time", () => {
    const pending = { ...sessionOf(ADMIN), contract: "pending" as const };
    const url = "https://nouvelle.example";
    expect(createWebhook(pending, { url, mode: "live" })).toEqual({ status: "contractRequired" });
    expect(createWebhook(pending, { url, mode: "test" }).status).toBe("ok");
  });

  it("PRO-07 EX13: one address per mode, five webhooks at most", () => {
    const admin = sessionOf(ADMIN);
    const url = "https://boutique.example/gofast";
    expect(createWebhook(admin, { url, mode: "live" })).toEqual({ status: "alreadyExists" });
    expect(createWebhook(admin, { url, mode: "test" }).status).toBe("ok");
    expect(createWebhook(admin, INPUT).status).toBe("ok");
    expect(listWebhooks(admin)).toHaveLength(MAX_WEBHOOKS);
    const sixth = { url: "https://autre.example", mode: "test" } as const;
    expect(createWebhook(admin, sixth)).toEqual({ status: "tooManyWebhooks" });
    expect(deleteWebhook(admin, "webhook-stock").status).toBe("ok");
    expect(createWebhook(admin, sixth).status).toBe("ok");
  });

  it("PRO-07 EX13: a deleted webhook, a fixture or an added one, is gone and then not found", () => {
    const admin = sessionOf(ADMIN);
    const made = createWebhook(admin, INPUT);
    if (made.status !== "ok") throw new Error(made.status);
    for (const id of ["webhook-shop", made.value.webhook.id]) {
      expect(deleteWebhook(admin, id)).toEqual({ status: "ok", value: null });
      expect(listWebhooks(admin).map((webhook) => webhook.id)).not.toContain(id);
      expect(deleteWebhook(admin, id)).toEqual({ status: "notFound" });
    }
  });

  it("PRO-07 EX13: another company sees none of them", () => {
    expect(listWebhooks({ ...sessionOf(USER), accountId: "acc-other" })).toEqual([]);
  });
});
