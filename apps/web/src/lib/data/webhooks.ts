import { teamMember } from "./accounts";
import type { ApiKeyMode } from "./api-keys";
import { FIXTURE_WEBHOOKS } from "./fixtures/webhooks";
import { readTable, removeRow, writeRow } from "./mock-db";
import { canPayOnAccount, type Session } from "./session";
import type { MerchantResult } from "./team";

/**
 * PRO-07 (screen P08): the webhooks of a company, as the mock of /v1/me/webhooks. The signing secret
 * is returned once by `createWebhook` and never written anywhere. The mock sends nothing.
 */
export type WebhookEventType = "order.status_changed" | "order.weight_price_changed";

export type Webhook = {
  id: string;
  mode: ApiKeyMode;
  url: string;
  events: WebhookEventType[];
  createdAt: string;
  /** `status` is null when the address gave no answer. Null when nothing was sent yet. */
  lastDelivery: { at: string; ok: boolean; status: number | null } | null;
};

export type WebhookInput = { url: string; mode: ApiKeyMode };

/** `secret` is shown once: it lives in the screen's memory only. */
export type CreatedWebhook = { webhook: Webhook; secret: string };

export const WEBHOOKS_TABLE = "fg.mock.webhooks";
export const WEBHOOK_URL_MAX = 500;
/** Webhooks of one company, live and test together (contract, provisional). */
export const MAX_WEBHOOKS = 5;

type WebhookRow = Webhook & { accountId: string; deleted?: boolean };

function webhookRows(accountId: string): WebhookRow[] {
  const saved = readTable<WebhookRow>(WEBHOOKS_TABLE);
  const added = Object.values(saved).filter(
    (row) => !FIXTURE_WEBHOOKS.some((webhook) => webhook.id === row.id),
  );
  return [...FIXTURE_WEBHOOKS.map((row): WebhookRow => saved[row.id] ?? row), ...added].filter(
    (row) => row.accountId === accountId && !row.deleted,
  );
}

const toWebhook = ({ id, mode, url, events, createdAt, lastDelivery }: WebhookRow): Webhook => ({
  id,
  mode,
  url,
  events,
  createdAt,
  lastDelivery,
});

const isAdmin = (session: Session) =>
  teamMember(session.accountId, session.userId)?.role === "admin";

/** Newest first. */
export function listWebhooks(session: Session): Webhook[] {
  return webhookRows(session.accountId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(toWebhook);
}

/** The contract's address rules that need no network: https, a public domain name, nothing extra. */
export function webhookAddressRefusal(value: string): "invalid" | "urlNotAllowed" | null {
  if (!value.startsWith("https://") || value.length > WEBHOOK_URL_MAX) return "invalid";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "invalid";
  }
  const host = url.hostname;
  const named = host.includes(".") && !/^[\d.]+$/.test(host);
  const local = /\.(localhost|local|internal)$/.test(host);
  return !named || local || url.port || url.username || url.password || url.hash
    ? "urlNotAllowed"
    : null;
}

export function createWebhook(
  session: Session,
  input: WebhookInput,
): MerchantResult<CreatedWebhook> {
  if (!isAdmin(session)) return { status: "forbidden" };
  const refused = webhookAddressRefusal(input.url);
  if (refused === "invalid") return { status: "invalid", fields: ["url"] };
  if (refused) return { status: refused };
  if (input.mode === "live" && !canPayOnAccount(session)) return { status: "contractRequired" };
  const rows = webhookRows(session.accountId);
  if (rows.some((row) => row.url === input.url && row.mode === input.mode)) {
    return { status: "alreadyExists" };
  }
  if (rows.length >= MAX_WEBHOOKS) return { status: "tooManyWebhooks" };
  const row: WebhookRow = {
    id: `webhook-${crypto.randomUUID()}`,
    accountId: session.accountId,
    mode: input.mode,
    url: input.url,
    events: ["order.status_changed", "order.weight_price_changed"],
    createdAt: new Date().toISOString(),
    lastDelivery: null,
  };
  writeRow(WEBHOOKS_TABLE, row.id, row);
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = `whsec_${btoa(String.fromCharCode(...bytes))}`;
  return { status: "ok", value: { webhook: toWebhook(row), secret } };
}

export function deleteWebhook(session: Session, id: string): MerchantResult<null> {
  if (!isAdmin(session)) return { status: "forbidden" };
  const row = webhookRows(session.accountId).find((other) => other.id === id);
  if (!row) return { status: "notFound" };
  // A fixture cannot be removed from the table: it is marked.
  if (FIXTURE_WEBHOOKS.some((webhook) => webhook.id === id)) {
    writeRow<WebhookRow>(WEBHOOKS_TABLE, id, { ...row, deleted: true });
  } else removeRow(WEBHOOKS_TABLE, id);
  return { status: "ok", value: null };
}
