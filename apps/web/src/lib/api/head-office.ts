import type { HeadOfficePort } from "../data/ports";
import type { createApiClient } from "./client";

/** FE-12: GET /v1/head-office. A failed read is no address: the page then stays as it is. */
export function createApiHeadOffice(client: ReturnType<typeof createApiClient>): HeadOfficePort {
  return {
    async read() {
      try {
        const { data, response } = await client.GET("/v1/head-office");
        return response.ok && data ? data.head_office : null;
      } catch {
        return null;
      }
    },
  };
}
