import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import { mockOrderChat, mockSendChatMessage } from "./chat";
import type { Session } from "./session";

const customer = { accountId: "acc-customer", userId: "u1" } as unknown as Session;
const ON_THE_WAY = "FG-7K4M-2QXP";

beforeEach(() => {
  useMemoryStorage();
});

describe("ESP-07 mock chat", () => {
  it("ESP-07 is open and empty while the driver is on the way, closed otherwise, null for another account", async () => {
    expect(await mockOrderChat(customer, ON_THE_WAY)).toMatchObject({
      orderId: ON_THE_WAY,
      state: "open",
      driverFirstName: "Sami",
      messages: [],
    });
    expect(await mockOrderChat(customer, "FG-5A1D-0008")).toMatchObject({
      state: "closed",
      driverFirstName: null,
    });
    const other = { accountId: "acc-nobody" } as unknown as Session;
    expect(await mockOrderChat(other, ON_THE_WAY)).toBeNull();
    expect(await mockSendChatMessage(other, ON_THE_WAY, "Bonjour", "k0")).toBe("failed");
  });

  it("ESP-07 keeps what is sent, once per key, and refuses when closed or full", async () => {
    expect(await mockSendChatMessage(customer, ON_THE_WAY, " Bonjour ", "k1")).toEqual({
      sentId: `${ON_THE_WAY}-1`,
    });
    expect(await mockSendChatMessage(customer, ON_THE_WAY, " Bonjour ", "k1")).toEqual({
      sentId: `${ON_THE_WAY}-1`,
    });
    const chat = await mockOrderChat(customer, ON_THE_WAY);
    expect(chat!.messages.map((m) => m.text)).toEqual(["Bonjour"]);
    expect(await mockSendChatMessage(customer, "FG-5A1D-0008", "Bonjour", "k2")).toBe("chatClosed");
    for (let i = 2; i <= 100; i += 1)
      await mockSendChatMessage(customer, ON_THE_WAY, `${i}`, `n${i}`);
    expect(await mockSendChatMessage(customer, ON_THE_WAY, "101", "n101")).toBe("chatFull");
  });
});
