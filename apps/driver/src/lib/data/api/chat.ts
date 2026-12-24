import type { components } from "@fastgo/contract";
import type { ChatPort, ChatRefusal, DriverAuthPort, MissionChat } from "../ports";
import { createApiClient, type ApiClientOptions } from "./client";
import { NetworkError, asErrorBody } from "./errors";

type Wire = components["schemas"];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null;
const isText = (v: unknown): v is string => typeof v === "string";
const isInstant = (v: unknown) => isText(v) && !Number.isNaN(Date.parse(v));

const isMessage = (v: unknown) =>
  isObj(v) &&
  isText(v.id) &&
  (v.from === "customer" || v.from === "driver") &&
  isText(v.text) &&
  isInstant(v.sent_at);

const isChat = (v: unknown): v is Wire["MissionChat"] =>
  isObj(v) &&
  (v.state === "open" || v.state === "closed") &&
  Number.isInteger(v.unread) &&
  (v.unread as number) >= 0 &&
  Array.isArray(v.messages) &&
  v.messages.every(isMessage);

const toChat = (c: Wire["MissionChat"]): MissionChat => ({
  state: c.state,
  unread: c.unread,
  messages: c.messages.map((m) => ({ id: m.id, from: m.from, text: m.text, sentAt: m.sent_at })),
});

/** 429: too many messages. 409 on `chat`: `chatClosed` or `chatFull`. Anything else is a plain failure. */
function refusal(status: number, error: unknown): ChatRefusal {
  if (status === 429) return "tooMany";
  if (status === 409) {
    const reason = asErrorBody(error)?.error.fields.find((f) => f.name === "chat")?.reason;
    if (reason === "chatClosed" || reason === "chatFull") return reason;
  }
  return "failed";
}

/** The API adapter of the driver's side of the chat (XC4, ESP-07), in the `missions` domain. Nothing of a chat is written to storage. */
export function createApiChat(
  auth: Pick<DriverAuthPort, "currentSession">,
  options: ApiClientOptions = {},
): ChatPort {
  const client = createApiClient(options);
  const signedIn = () => auth.currentSession()?.driverId ?? null;
  // A lost answer is null; so is any call without a session.
  async function call<T>(run: () => Promise<T>): Promise<T | null> {
    if (signedIn() === null) return null;
    try {
      return await run();
    } catch (caught) {
      if (caught instanceof NetworkError) return null;
      throw caught;
    }
  }

  return {
    async read(missionId) {
      const driver = signedIn();
      const answer = await call(() =>
        client.GET("/v1/missions/{id}/chat", { params: { path: { id: missionId } } }),
      );
      // An answer that arrives after the driver changed belongs to the previous one: it is dropped.
      if (answer === null || answer.response.status !== 200 || signedIn() !== driver) return null;
      const data: unknown = answer.data;
      return isChat(data) ? toChat(data) : null;
    },

    async send(missionId, text, key) {
      const answer = await call(() =>
        client.POST("/v1/missions/{id}/chat/messages", {
          params: { path: { id: missionId }, header: { "Idempotency-Key": key } },
          body: { text },
        }),
      );
      if (answer === null) return { ok: false, reason: "failed" };
      if (answer.response.status !== 201)
        return { ok: false, reason: refusal(answer.response.status, answer.error) };
      const data: unknown = answer.data;
      return isObj(data) && isText(data.id) && isInstant(data.sent_at)
        ? { ok: true, id: data.id, sentAt: data.sent_at as string }
        : { ok: false, reason: "failed" };
    },

    async markRead(missionId, upTo) {
      const answer = await call(() =>
        client.PUT("/v1/missions/{id}/chat/read", {
          params: { path: { id: missionId } },
          body: { up_to: upTo },
        }),
      );
      return answer?.response.status === 204;
    },
  };
}
