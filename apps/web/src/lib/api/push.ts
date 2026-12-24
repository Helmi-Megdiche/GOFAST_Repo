import type { PushPort } from "../data/ports";
import type { createApiClient } from "./client";
import { AuthRequiredError, ServerError, traceIdOf } from "./errors";

type Client = ReturnType<typeof createApiClient>;

function fail(status: number, error: unknown): never {
  if (status === 401) throw new AuthRequiredError();
  throw new ServerError(traceIdOf(error));
}

/** /v1/me/push-subscriptions (IP02, #177). Throws NetworkError, AuthRequiredError or ServerError. */
export function createApiPush(client: Client): PushPort {
  const PATH = "/v1/me/push-subscriptions";
  return {
    available: true,
    async publicKey() {
      const { data, error, response } = await client.GET(PATH);
      if (response.ok && data) return data.public_key;
      // A role the route is not for.
      if (response.status === 403) return null;
      return fail(response.status, error);
    },
    async save(subscription) {
      const { error, response } = await client.POST(PATH, { body: subscription });
      if (!response.ok) fail(response.status, error);
    },
    async remove(endpoint) {
      const { error, response } = await client.DELETE(PATH, { body: { endpoint } });
      if (!response.ok) fail(response.status, error);
    },
  };
}
