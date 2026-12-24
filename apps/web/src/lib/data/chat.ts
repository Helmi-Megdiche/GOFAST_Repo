import { getAccountOrder } from "./account-orders";
import { mockOrderDriver } from "./delivery-driver";
import type { Session } from "./session";

/** ESP-07: the chat between the customer who ordered and the driver. Views and the mock. */
export type ChatMessageView = {
  id: string;
  from: "customer" | "driver";
  text: string;
  sentAtUtc: string;
  /** Written during an earlier delivery attempt: its driver may be another person. */
  earlier: boolean;
};

export type OrderChatView = {
  /** The order's id, as the live event `order.message` names it. */
  orderId: string;
  state: "open" | "closed";
  driverFirstName: string | null;
  /** The driver's messages nobody on the customer's side has read. */
  unread: number;
  messages: ChatMessageView[];
};

export type SendChatRefusal = "failed" | "tooMany" | "chatFull" | "chatClosed";
export type SendChatResult = { sentId: string } | SendChatRefusal;

export const NO_CHAT: OrderChatView = {
  orderId: "",
  state: "closed",
  driverFirstName: null,
  unread: 0,
  messages: [],
};

/** PROVISIONAL (cahier silent), as packages/contract/schemas/chat.yaml. */
export const CHAT_MAX_LENGTH = 500;
const CHAT_MAX_MESSAGES = 100;
/** PROVISIONAL: how often an open chat is read again while the live channel is not connected. */
export const CHAT_POLL_MS = 30_000;

/** The mock keeps messages in memory only: gone with the page. */
const mockMessages = new Map<string, ChatMessageView[]>();
/** The message each key wrote. */
const mockKeys = new Map<string, string>();

/** Mock of GET /v1/orders/{id}/chat: open while the driver is on the way. */
export async function mockOrderChat(session: Session, code: string): Promise<OrderChatView | null> {
  const order = getAccountOrder(session, code);
  if ("notFound" in order) return null;
  const driver = await mockOrderDriver(session, code);
  const open = driver?.state === "onTheWay";
  return {
    orderId: order.code,
    state: open ? "open" : "closed",
    driverFirstName: open ? driver.firstName : null,
    unread: 0,
    messages: [...(mockMessages.get(order.code) ?? [])],
  };
}

/** Mock of POST /v1/orders/{id}/chat/messages; a key already seen writes nothing more. */
export async function mockSendChatMessage(
  session: Session,
  code: string,
  text: string,
  key: string,
  now: number = Date.now(),
): Promise<SendChatResult> {
  const chat = await mockOrderChat(session, code);
  if (!chat) return "failed";
  const known = mockKeys.get(key);
  if (known) return { sentId: known };
  if (chat.state !== "open") return "chatClosed";
  if (chat.messages.filter((m) => m.from === "customer").length >= CHAT_MAX_MESSAGES)
    return "chatFull";
  const id = `${chat.orderId}-${chat.messages.length + 1}`;
  mockKeys.set(key, id);
  mockMessages.set(chat.orderId, [
    ...chat.messages,
    {
      id,
      from: "customer",
      text: text.trim(),
      sentAtUtc: new Date(now).toISOString(),
      earlier: false,
    },
  ]);
  return { sentId: id };
}
