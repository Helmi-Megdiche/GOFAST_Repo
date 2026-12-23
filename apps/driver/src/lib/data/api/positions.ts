import type { DriverAuthPort, PositionItem, PositionPort } from "../ports";
import { createApiClient, type ApiClientOptions } from "./client";
import { positionBody, positionResult } from "./position-answer";

/**
 * The API adapter of positions (LIV-02, R305), on the `missions` domain like the duty switch. `POST /v1/positions`: 200 ok; 400 on
 * `items[n].occurred_at` drops those items; 409 (`eventReused`) drops the batch; 401 and 403 end the sending; a lost answer or a 5xx
 * keeps the points. A 400 without a readable index drops the whole batch (else the same bad batch would be sent forever).
 */
export function createApiPositions(
  auth: Pick<DriverAuthPort, "currentSession">,
  options: ApiClientOptions = {},
): PositionPort {
  const client = createApiClient(options);
  return {
    async send(driverId, items: PositionItem[]) {
      if (auth.currentSession()?.driverId !== driverId) return { kind: "ended" };
      try {
        const { data, response, error } = await client.POST("/v1/positions", {
          body: positionBody(items),
        });
        return positionResult(response.status, response.status === 200 ? data : error, items);
      } catch {
        return positionResult(null, null, items);
      }
    },
  };
}
