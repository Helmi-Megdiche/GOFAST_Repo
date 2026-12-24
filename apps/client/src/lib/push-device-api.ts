import { createApiClient } from "@/lib/api/client";
import { AuthRequiredError, ServerError, traceIdOf } from "@/lib/api/errors";

function fail(status: number, error: unknown): never {
  if (status === 401) throw new AuthRequiredError();
  throw new ServerError(traceIdOf(error));
}

/** /v1/me/push-devices (APP-04). Throws NetworkError, AuthRequiredError or ServerError. */
export function createPushDeviceApi(client = createApiClient()) {
  const PATH = "/v1/me/push-devices";
  return {
    async available(): Promise<boolean> {
      const { data, error, response } = await client.GET(PATH);
      if (response.ok && data) return data.available;
      return fail(response.status, error);
    },
    async register(token: string): Promise<void> {
      const { error, response } = await client.POST(PATH, { body: { token } });
      if (!response.ok) fail(response.status, error);
    },
    async remove(token: string): Promise<void> {
      const { error, response } = await client.DELETE(PATH, { body: { token } });
      if (!response.ok) fail(response.status, error);
    },
  };
}
export type PushDeviceApi = ReturnType<typeof createPushDeviceApi>;
