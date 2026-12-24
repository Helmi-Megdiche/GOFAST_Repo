/**
 * The code samples of the API documentation (PRO-07). Not translated, always left-to-right.
 * `{base}` is replaced by the site's address followed by /v1. Fake name and phone, no real key.
 * The field names follow packages/contract (schemas/partner.yaml).
 */
export const API_SAMPLES = {
  base: "{base}",
  header: "Authorization: Bearer $GOFAST_API_KEY",
  create: `curl -X POST "{base}/partner/orders" \\
  -H "Authorization: Bearer $GOFAST_API_KEY" \\
  -H "Idempotency-Key: 6f1c2a9e-7b4d-4c8a-9e31-2d5a8b0c4f17" \\
  -H "Content-Type: application/json" \\
  -d '{
    "service": "standard",
    "parcel_type": "small",
    "parcels": [{ "weight_g": 1500, "cod_millimes": 48500 }],
    "content": "Vêtements",
    "payment_mode": "cashPickup",
    "pickup": {
      "address": "12 rue des Jasmins",
      "city": "La Marsa",
      "start_at": "2027-01-15T09:00:00Z",
      "end_at": "2027-01-15T11:00:00Z"
    },
    "recipient": {
      "name": "Amel Ben Salah",
      "phone": "+21620000000",
      "address": "5 avenue de la Liberté",
      "city": "Le Bardo"
    }
  }'`,
  read: `curl "{base}/partner/orders/ORDER_ID" \\
  -H "Authorization: Bearer $GOFAST_API_KEY"

curl "{base}/partner/orders?limit=20&cursor=NEXT_CURSOR" \\
  -H "Authorization: Bearer $GOFAST_API_KEY"`,
  webhookBody: `POST /gofast HTTP/1.1
Content-Type: application/json
webhook-id: 3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d
webhook-timestamp: 1800003600
webhook-signature: v1,BASE64_SIGNATURE

{
  "type": "order.status_changed",
  "timestamp": "2027-01-15T09:00:00Z",
  "data": {
    "order_id": "8a1c5b2e-3d4f-4a6b-9c7d-1e2f3a4b5c6d",
    "tracking_number": "TEST-9QK2M4XA",
    "status": "received",
    "previous_status": null,
    "test": true
  }
}`,
  verifyNode: `const crypto = require("node:crypto");
const http = require("node:http");

// rawBody: the body exactly as received, before any JSON parsing.
function verifyWebhook(secret, headers, rawBody) {
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signatures = headers["webhook-signature"];
  if (!id || !timestamp || !signatures) return false;
  // Refuse a message whose time is more than 5 minutes away.
  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300)) return false;
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const expected = crypto
    .createHmac("sha256", key)
    .update(id + "." + timestamp + ".")
    .update(rawBody)
    .digest();
  return signatures.split(" ").some((signature) => {
    const [version, value] = signature.split(",");
    if (version !== "v1" || !value) return false;
    const received = Buffer.from(value, "base64");
    return received.length === expected.length && crypto.timingSafeEqual(received, expected);
  });
}

const handled = new Set(); // Keep these in your database.

http
  .createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const rawBody = Buffer.concat(chunks);
      const secret = process.env.GOFAST_WEBHOOK_SECRET;
      if (!verifyWebhook(secret, request.headers, rawBody)) {
        response.writeHead(400).end();
        return;
      }
      response.writeHead(200).end(); // Answer first, then do the work.
      const id = request.headers["webhook-id"];
      if (handled.has(id)) return;
      handled.add(id);
      const event = JSON.parse(rawBody.toString("utf8"));
      console.log(event.data.tracking_number, event.data.status);
    });
  })
  .listen(3000);`,
  verifyPhp: `<?php
// $body: the body exactly as received, before any JSON decoding.
function verify_webhook(string $secret, array $headers, string $body): bool
{
    $id = $headers['webhook-id'] ?? '';
    $timestamp = $headers['webhook-timestamp'] ?? '';
    $signatures = $headers['webhook-signature'] ?? '';
    // Refuse a message whose time is more than 5 minutes away.
    if ($id === '' || !ctype_digit($timestamp) || abs(time() - (int) $timestamp) > 300) {
        return false;
    }
    $key = base64_decode(substr($secret, strlen('whsec_')));
    $expected = 'v1,' . base64_encode(hash_hmac('sha256', "$id.$timestamp.$body", $key, true));
    foreach (explode(' ', $signatures) as $signature) {
        if (hash_equals($expected, $signature)) {
            return true;
        }
    }
    return false;
}

$body = file_get_contents('php://input');
$headers = [
    'webhook-id' => $_SERVER['HTTP_WEBHOOK_ID'] ?? '',
    'webhook-timestamp' => $_SERVER['HTTP_WEBHOOK_TIMESTAMP'] ?? '',
    'webhook-signature' => $_SERVER['HTTP_WEBHOOK_SIGNATURE'] ?? '',
];
if (!verify_webhook((string) getenv('GOFAST_WEBHOOK_SECRET'), $headers, $body)) {
    http_response_code(400);
    exit;
}
// If your database already has this webhook-id, stop here: it was handled.
// Else save it with the event, answer 200, and do long work later.
$event = json_decode($body, true);
http_response_code(200);`,
  webhookManage: `curl "{base}/partner/webhooks" \\
  -H "Authorization: Bearer $GOFAST_API_KEY"

curl -X POST "{base}/partner/webhooks" \\
  -H "Authorization: Bearer $GOFAST_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "url": "https://boutique.example/gofast" }'

curl -X DELETE "{base}/partner/webhooks/WEBHOOK_ID" \\
  -H "Authorization: Bearer $GOFAST_API_KEY"`,
} as const;
