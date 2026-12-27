import { beforeEach, describe, expect, it, vi } from "vitest";
import { setSession, type Session } from "@/lib/data/session";
import { loadDraft, lockDraft, unlockDraft, updateDraft } from "@/lib/order/draft";
import { forgetDestination, takeWaitingDestination, writeDestination } from "./destination";
import type * as Address from "@fastgo/ui/address";

vi.mock("@fastgo/ui/address", async (original) => ({
  ...(await original<typeof Address>()),
  canDrawMap: async () => false,
}));

const TEXT = "Rue Ibn Khaldoun";
const at = (zoneId: string) => ({
  name: TEXT,
  area: "",
  text: TEXT,
  pin: { x: 10.2, y: 36.8 },
  zoneId,
});
const named = () =>
  updateDraft((draft) => ({
    ...draft,
    recipient: { ...draft.recipient, name: "Youssef T.", instructions: "code 1234" },
  }));

beforeEach(() => {
  localStorage.clear();
  forgetDestination();
  setSession({ accountId: "a1", userId: "a1", kind: "customer" } as Session);
});

describe("APP-02: the address typed on home", () => {
  it("keeps the recipient for the same place, not for the same street name in another town", async () => {
    await writeDestination({ text: TEXT, picked: at("z1") });
    named();
    await writeDestination({ text: TEXT, picked: at("z1") });
    expect(loadDraft()!.recipient.name).toBe("Youssef T.");
    await writeDestination({ text: TEXT, picked: at("z2") });
    expect(loadDraft()!.recipient).toMatchObject({
      name: "",
      instructions: "",
      address: { text: TEXT, zoneId: "z2" },
    });
  });

  it("GH-143: typed while the draft waits for its owner, it is used after the sign-in", async () => {
    named();
    lockDraft("a1");
    await writeDestination({ text: "99 avenue Autre", picked: null });
    unlockDraft("a1");
    await takeWaitingDestination();
    expect(loadDraft()!.recipient).toMatchObject({
      name: "",
      address: { text: "99 avenue Autre" },
    });
  });

  it("is dropped when home opens again", async () => {
    named();
    lockDraft("a1");
    await writeDestination({ text: "99 avenue Autre", picked: null });
    forgetDestination();
    unlockDraft("a1");
    await takeWaitingDestination();
    expect(loadDraft()!.recipient).toMatchObject({ name: "Youssef T.", address: { text: "" } });
  });
});
