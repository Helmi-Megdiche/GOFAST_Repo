import { now } from "../../clock";
import { readItem } from "../../storage";
import type { ChatMessage, ChatPort, DriverAuthPort, MissionChat } from "../ports";
import { loadMissions } from "./missions";
import { CHAT_KEY, OFFLINE_KEY, readTable, writeTable } from "./tables";

/** The limits of the contract (PROVISIONAL): 500 characters, 100 messages a side and a delivery, 20 a minute. */
const MAX_TEXT = 500;
const MAX_PER_SIDE = 100;
const MAX_PER_MINUTE = 20;

export type MockChatRow = {
  messages: ChatMessage[];
  /** The last message the driver has read. */
  readUpTo: string | null;
  /** Idempotency-Key to the message it stored, for the replay by key. */
  keys: Record<string, string>;
};

/** One message of the customer on the fixture delivery mission (fake), while the table was never written. */
export const SEEDED_MISSION = "mis-2";
const SEED: MockChatRow = {
  messages: [
    {
      id: "msg-seed-1",
      from: "customer",
      text: "Bonjour, vous arrivez vers quelle heure ?",
      sentAt: "2026-12-09T08:15:00.000Z",
    },
  ],
  readUpTo: null,
  keys: {},
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isMessage = (v: unknown) =>
  isObj(v) &&
  typeof v.id === "string" &&
  (v.from === "customer" || v.from === "driver") &&
  typeof v.text === "string" &&
  typeof v.sentAt === "string";
const isRow = (v: unknown): v is MockChatRow =>
  isObj(v) &&
  Array.isArray(v.messages) &&
  v.messages.every(isMessage) &&
  (v.readUpTo === null || typeof v.readUpTo === "string") &&
  isObj(v.keys);

const table = (): Map<string, MockChatRow> =>
  readItem(CHAT_KEY) === null
    ? new Map([[SEEDED_MISSION, structuredClone(SEED)]])
    : readTable(CHAT_KEY, isRow);

/** The mock of the chat: open for the signed-in driver's own accepted or arrived delivery missions. */
export function createMockChatPort(auth: Pick<DriverAuthPort, "currentSession">): ChatPort {
  const offline = () => readItem(OFFLINE_KEY) === "1";
  /** `null`: not this driver's delivery mission (the API answers 404). */
  function stateOf(missionId: string): MissionChat["state"] | null {
    const driver = auth.currentSession()?.driverId;
    const mission = loadMissions().get(missionId);
    if (driver === undefined || mission?.driverId !== driver || mission.kind !== "delivery")
      return null;
    return mission.status === "accepted" || mission.status === "arrived" ? "open" : "closed";
  }

  return {
    async read(missionId) {
      const state = offline() ? null : stateOf(missionId);
      if (state === null) return null;
      if (state === "closed") return { state, unread: 0, messages: [] };
      const row = table().get(missionId);
      const messages = row?.messages ?? [];
      const read = messages.findIndex((m) => m.id === row?.readUpTo);
      return {
        state,
        unread: messages.slice(read + 1).filter((m) => m.from === "customer").length,
        messages,
      };
    },

    async send(missionId, text, key) {
      const state = offline() ? null : stateOf(missionId);
      const trimmed = text.trim();
      if (state === null || trimmed === "" || trimmed.length > MAX_TEXT)
        return { ok: false, reason: "failed" };
      const rows = table();
      const row = rows.get(missionId) ?? { messages: [], readUpTo: null, keys: {} };
      const replayed = row.messages.find((m) => m.id === row.keys[key]);
      if (replayed) return { ok: true, id: replayed.id, sentAt: replayed.sentAt };
      if (state === "closed") return { ok: false, reason: "chatClosed" };
      const mine = row.messages.filter((m) => m.from === "driver");
      if (mine.length >= MAX_PER_SIDE) return { ok: false, reason: "chatFull" };
      if (mine.filter((m) => now() - Date.parse(m.sentAt) < 60_000).length >= MAX_PER_MINUTE)
        return { ok: false, reason: "tooMany" };
      const message: ChatMessage = {
        id: crypto.randomUUID(),
        from: "driver",
        text: trimmed,
        sentAt: new Date(now()).toISOString(),
      };
      row.messages.push(message);
      row.keys[key] = message.id;
      rows.set(missionId, row);
      return writeTable(CHAT_KEY, rows)
        ? { ok: true, id: message.id, sentAt: message.sentAt }
        : { ok: false, reason: "failed" };
    },

    async markRead(missionId, upTo) {
      if (offline() || stateOf(missionId) === null) return false;
      const rows = table();
      const row = rows.get(missionId);
      if (!row?.messages.some((m) => m.id === upTo)) return true;
      row.readUpTo = upTo;
      return writeTable(CHAT_KEY, rows);
    },
  };
}
