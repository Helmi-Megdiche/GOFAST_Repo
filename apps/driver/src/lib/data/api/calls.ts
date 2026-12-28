import type { CallPort, CallRefusal, DriverAuthPort } from "../ports";
import { createApiClient, type ApiClientOptions } from "./client";
import { NetworkError, asErrorBody } from "./errors";

const REASONS: readonly CallRefusal[] = [
  "callClosed",
  "callLimit",
  "noPhone",
  "callNotStarted",
  "callUnknown",
];

/** 409 and 503 name their reason on `call`; 429 is too many; anything else is a plain failure. */
function refusal(status: number, error: unknown): CallRefusal {
  if (status === 429) return "tooMany";
  if (status === 409 || status === 503) {
    const named = asErrorBody(error)?.error.fields.find((f) => f.name === "call")?.reason;
    const known = REASONS.find((r) => r === named);
    if (known) return known;
  }
  return "failed";
}

/** SUI-08: the driver's side of the masked call, in the `missions` domain. No number is ever in an answer. */
export function createApiCalls(
  auth: Pick<DriverAuthPort, "currentSession">,
  options: ApiClientOptions = {},
): CallPort {
  const client = createApiClient(options);
  return {
    async call(missionId, key) {
      if (!auth.currentSession()) return "failed";
      try {
        const answer = await client.POST("/v1/missions/{id}/calls", {
          params: { path: { id: missionId }, header: { "Idempotency-Key": key } },
        });
        return answer.response.status === 201
          ? "ringing"
          : refusal(answer.response.status, answer.error);
      } catch (error) {
        if (error instanceof NetworkError) return "failed";
        throw error;
      }
    },
  };
}
