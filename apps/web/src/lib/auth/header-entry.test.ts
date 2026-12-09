import { describe, expect, it } from "vitest";
import type { Session } from "../data/session";
import { headerEntry } from "./header-entry";

const session = (kind: Session["kind"]): Session => ({
  accountId: "acc-1",
  userId: "usr-1",
  role: kind === "merchant" ? "admin" : null,
  kind,
  contract: kind === "merchant" ? "validated" : null,
  phoneVerified: true,
  maskedPhone: "+216 98 ••• 001",
});

describe("N8: the header entry follows the session", () => {
  it("signed out, or not read yet: sign in", () => {
    expect(headerEntry(null)).toEqual({ label: "signIn", href: "/connexion" });
    expect(headerEntry(undefined)).toEqual({ label: "signIn", href: "/connexion" });
  });
  it("signed in: the account, client or pro space", () => {
    expect(headerEntry(session("customer"))).toEqual({ label: "account", href: "/compte" });
    expect(headerEntry(session("merchant"))).toEqual({ label: "account", href: "/pro" });
  });
});
