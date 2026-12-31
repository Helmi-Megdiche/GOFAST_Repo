import type { components } from "@fastgo/contract";
import type { WebhooksPort } from "../data/ports";
import type { MerchantResult } from "../data/team";
import type { Webhook } from "../data/webhooks";
import type { createApiClient } from "./client";
import { AuthRequiredError, ServerError, asErrorBody, fieldNamesOf, traceIdOf } from "./errors";

type Client = ReturnType<typeof createApiClient>;

/**
 * PRO-07 (screen P08): /v1/me/webhooks. The signing secret of a creation goes straight to the
 * caller: nothing is kept here. A creation has no Idempotency-Key, so it is never sent again by
 * itself: a lost answer is the screen's to explain.
 */
const NO_STORE = { cache: "no-store" } as const;

const RULE_REASONS = [
  "urlNotAllowed",
  "alreadyExists",
  "tooManyWebhooks",
  "contractRequired",
] as const;

/** 401 throws; every other status the caller has no case for is a ServerError with the trace id only. */
function fail(status: number, error: unknown): never {
  if (status === 401) throw new AuthRequiredError();
  throw new ServerError(traceIdOf(error));
}

function refusal(status: number, error: unknown): MerchantResult<never> {
  if (status === 400) return { status: "invalid", fields: fieldNamesOf(error) };
  if (status === 403) return { status: "forbidden" };
  if (status === 404) return { status: "notFound" };
  const body = asErrorBody(error)?.error;
  const reasons = body?.fields?.map((field) => field.reason) ?? [];
  const reason = RULE_REASONS.find((known) => reasons.includes(known));
  if (status === 422 && reason) return { status: reason };
  // Only the API's own 503 says that nothing was made; another one is a lost answer.
  if (status === 503 && body?.code === "PROVIDER_UNAVAILABLE") return { status: "unavailable" };
  return fail(status, error);
}

const toWebhook = (webhook: components["schemas"]["Webhook"]): Webhook => ({
  id: webhook.id,
  mode: webhook.mode,
  url: webhook.url,
  events: webhook.events,
  createdAt: webhook.created_at,
  lastDelivery: webhook.last_delivery,
});

export function createApiWebhooks(client: Client): WebhooksPort {
  return {
    kind: "api",

    async listWebhooks() {
      const { data, error, response } = await client.GET("/v1/me/webhooks", NO_STORE);
      if (!response.ok || !data) fail(response.status, error);
      return data.map(toWebhook);
    },

    async createWebhook(_session, input) {
      const { data, error, response } = await client.POST("/v1/me/webhooks", {
        ...NO_STORE,
        body: { url: input.url, mode: input.mode },
      });
      if (response.ok && data) {
        return { status: "ok", value: { webhook: toWebhook(data.webhook), secret: data.secret } };
      }
      // A 403 with no answer of ours comes from the firewall in front: it refused the address, not the person.
      if (response.status === 403 && !asErrorBody(error)) return { status: "urlNotAllowed" };
      return refusal(response.status, error);
    },

    async deleteWebhook(_session, id) {
      const { error, response } = await client.DELETE("/v1/me/webhooks/{id}", {
        ...NO_STORE,
        params: { path: { id } },
      });
      return response.ok ? { status: "ok", value: null } : refusal(response.status, error);
    },
  };
}
