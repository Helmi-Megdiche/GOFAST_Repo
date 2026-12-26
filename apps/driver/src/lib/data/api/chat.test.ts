import { describe, expect, it, vi } from "vitest";
import { createApiChat } from "./chat";

const DRIVER = "22222222-2222-4222-8222-222222222222";
const KEY = "33333333-3333-4333-8333-333333333333";
const AT = "2026-12-09T10:00:00.000Z";
const CHAT = {
  state: "open",
  unread: 1,
  messages: [{ id: "c1", from: "customer", text: "Bonjour", sent_at: AT }],
};

const json = (status: number, data: unknown) =>
  new Response(data === null ? null : JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
const errorBody = (code: string, name: string, reason: string) => ({
  error: { code, message: "x", fields: [{ name, reason }], trace_id: "t1" },
});

function setup(handler: (request: Request) => Promise<Response>) {
  const fetchImpl = vi.fn(handler);
  const onUnauthorized = vi.fn();
  let current: string | null = DRIVER;
  const chat = createApiChat(
    {
      currentSession: () =>
        current === null
          ? null
          : { driverId: current, firstName: "Sami", deviceId: "d", managerPhone: null },
    },
    {
      fetch: fetchImpl,
      baseUrl: "http://d.test",
      locale: () => "fr",
      onServerTime: () => {},
      onUnauthorized,
    },
  );
  const request = () => fetchImpl.mock.calls[0]![0];
  return { chat, fetchImpl, request, onUnauthorized, switchDriver: (id: string) => (current = id) };
}

describe("XC4 chat API adapter", () => {
  it("ESP-07 reads a chat and maps the names", async () => {
    const { chat, request } = setup(async () => json(200, CHAT));
    expect(await chat.read("m1")).toEqual({
      state: "open",
      unread: 1,
      messages: [{ id: "c1", from: "customer", text: "Bonjour", sentAt: AT }],
    });
    expect(new URL(request().url).pathname).toBe("/v1/missions/m1/chat");
  });

  it("ESP-07 answers null for another shape, an error, a lost answer or another driver", async () => {
    for (const body of [{}, { ...CHAT, messages: [{ id: "c1" }] }, { ...CHAT, unread: -1 }])
      expect(await setup(async () => json(200, body)).chat.read("m1")).toBeNull();
    expect(
      await setup(async () => json(404, errorBody("NOT_FOUND", "id", "x"))).chat.read("m1"),
    ).toBeNull();
    expect(
      await setup(async () => {
        throw new TypeError("cut");
      }).chat.read("m1"),
    ).toBeNull();
    const late = setup(async () => {
      late.switchDriver("other");
      return json(200, CHAT);
    });
    expect(await late.chat.read("m1")).toBeNull();
  });

  it("ESP-07 sends the text with its Idempotency-Key", async () => {
    const { chat, request } = setup(async () => json(201, { id: "c2", sent_at: AT }));
    expect(await chat.send("m1", "J'arrive", KEY)).toEqual({ ok: true, id: "c2", sentAt: AT });
    expect(request().headers.get("Idempotency-Key")).toBe(KEY);
    expect(await request().json()).toEqual({ text: "J'arrive" });
  });

  it("ESP-07 names each refusal of a send", async () => {
    const cases = [
      [409, errorBody("STATE_CONFLICT", "chat", "chatClosed"), "chatClosed"],
      [409, errorBody("STATE_CONFLICT", "chat", "chatFull"), "chatFull"],
      [409, errorBody("IDEMPOTENCY_KEY_REUSED", "key", "x"), "failed"],
      [429, errorBody("TOO_MANY_ATTEMPTS", "x", "x"), "tooMany"],
      [500, errorBody("INTERNAL", "x", "x"), "failed"],
      [201, { nope: true }, "failed"],
    ] as const;
    for (const [status, body, reason] of cases) {
      const { chat } = setup(async () => json(status, body));
      expect(await chat.send("m1", "x", KEY)).toEqual({ ok: false, reason });
    }
    const cut = setup(async () => {
      throw new TypeError("cut");
    });
    expect(await cut.chat.send("m1", "x", KEY)).toEqual({ ok: false, reason: "failed" });
  });

  it("ESP-07 marks read up to an id; anything but 204 is not done", async () => {
    const ok = setup(async () => json(204, null));
    expect(await ok.chat.markRead("m1", "c1")).toBe(true);
    expect(await ok.request().json()).toEqual({ up_to: "c1" });
    const ko = setup(async () => json(500, errorBody("INTERNAL", "x", "x")));
    expect(await ko.chat.markRead("m1", "c1")).toBe(false);
  });
});
