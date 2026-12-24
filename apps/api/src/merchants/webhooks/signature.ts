import { createHmac, randomBytes } from "node:crypto";

// PRO-07: the signature of the Standard Webhooks specification (standardwebhooks.com), symmetric `v1`.

export const newWebhookSecret = (): Buffer => randomBytes(32);

/** What the merchant is given, once. */
export const secretText = (secret: Buffer): string => `whsec_${secret.toString("base64")}`;

/** The headers of ONE try: the timestamp is its moment, the id is the event's at every try. */
export function webhookHeaders(
  secret: Buffer,
  id: string,
  at: Date,
  body: string,
): Record<string, string> {
  const timestamp = String(Math.floor(at.getTime() / 1000));
  const signature = createHmac("sha256", secret)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return {
    "content-type": "application/json",
    "user-agent": "GOFAST-Webhooks/1",
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`,
  };
}
