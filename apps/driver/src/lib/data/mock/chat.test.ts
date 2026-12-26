import { beforeEach, describe, expect, it } from "vitest";
import { AMINE_ID, SAMI_ID } from "../fixtures/driver-ids";
import { FIXTURE_MISSIONS } from "../fixtures/missions";
import { createMockChatPort } from "./chat";
import { CHAT_KEY, MISSIONS_KEY, OFFLINE_KEY } from "./tables";

let driver: string | null = SAMI_ID;
const port = createMockChatPort({
  currentSession: () =>
    driver === null
      ? null
      : { driverId: driver, firstName: "x", deviceId: "d", managerPhone: null },
});
const setStatus = (status: string) =>
  localStorage.setItem(
    MISSIONS_KEY,
    JSON.stringify(
      Object.fromEntries(FIXTURE_MISSIONS.map((m) => [m.id, { ...m, status }] as const)),
    ),
  );

describe("XC4 chat mock", () => {
  beforeEach(() => {
    driver = SAMI_ID;
    localStorage.clear();
  });

  it("ESP-07 seeds one customer message on the fixture delivery and marks it read", async () => {
    const chat = await port.read("mis-2");
    expect(chat).toMatchObject({ state: "open", unread: 1 });
    expect(chat?.messages).toHaveLength(1);
    expect(await port.markRead("mis-2", chat!.messages[0]!.id)).toBe(true);
    expect(await port.read("mis-2")).toMatchObject({ unread: 0 });
  });

  it("ESP-07 is only for the driver's own delivery missions, and closes with them", async () => {
    expect(await port.read("mis-1")).toBeNull(); // a pickup
    driver = AMINE_ID;
    expect(await port.read("mis-2")).toBeNull();
    driver = SAMI_ID;
    setStatus("finished");
    expect(await port.read("mis-2")).toEqual({ state: "closed", unread: 0, messages: [] });
    expect(await port.send("mis-2", "x", "k")).toEqual({ ok: false, reason: "chatClosed" });
  });

  it("ESP-07 stores a trimmed message once per key, and keeps the seed", async () => {
    const first = await port.send("mis-2", "  J'arrive  ", "k1");
    const replay = await port.send("mis-2", "J'arrive", "k1");
    expect(first).toEqual(replay);
    expect((await port.read("mis-2"))?.messages.map((m) => m.text)).toEqual([
      "Bonjour, vous arrivez vers quelle heure ?",
      "J'arrive",
    ]);
  });

  it("ESP-07 refuses the 21st message of a minute and the 101st of a delivery", async () => {
    for (let i = 0; i < 20; i += 1) await port.send("mis-2", "x", `k${i}`);
    expect(await port.send("mis-2", "x", "k20")).toEqual({ ok: false, reason: "tooMany" });
    localStorage.setItem(
      CHAT_KEY,
      JSON.stringify({
        "mis-2": {
          messages: Array.from({ length: 100 }, (_, i) => ({
            id: `m${i}`,
            from: "driver",
            text: "x",
            sentAt: "2020-01-01T00:00:00.000Z",
          })),
          readUpTo: null,
          keys: {},
        },
      }),
    );
    expect(await port.send("mis-2", "x", "new")).toEqual({ ok: false, reason: "chatFull" });
  });

  it("ESP-07 answers nothing while unreachable, and a damaged table reads as empty", async () => {
    localStorage.setItem(OFFLINE_KEY, "1");
    expect(await port.read("mis-2")).toBeNull();
    expect(await port.send("mis-2", "x", "k")).toEqual({ ok: false, reason: "failed" });
    localStorage.clear();
    localStorage.setItem(CHAT_KEY, "{broken");
    expect((await port.read("mis-2"))?.messages).toEqual([]);
  });
});
