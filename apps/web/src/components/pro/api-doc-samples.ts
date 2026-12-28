/**
 * The code samples of the API documentation (PRO-07). Not translated, always left-to-right.
 * `{base}` is replaced by the site's address followed by /v1. Fake name and phone, no real key.
 * The field names follow packages/contract (schemas/partner.yaml).
 */
export const API_SAMPLES = {
  base: "{base}",
  header: "Authorization: Bearer $APEX_DELIVERY_API_KEY",
  create: `curl -X POST "{base}/partner/orders" \\
  -H "Authorization: Bearer $APEX_DELIVERY_API_KEY" \\
  -H "Idempotency-Key: 6f1c2a9e-7b4d-4c8a-9e31-2d5a8b0c4f17" \\
  -H "Content-Type: application/json" \\
  -d '{
    "service": "standard",
    "parcel_type": "small",
    "parcels": [{ "weight_g": 1500, "cod_millimes": 48500 }],
    "content": "Vêtements",
    "payment_mode": "cashPickup",
    "reference": "CMD-1001",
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
  -H "Authorization: Bearer $APEX_DELIVERY_API_KEY"

curl "{base}/partner/orders?limit=20&cursor=NEXT_CURSOR" \\
  -H "Authorization: Bearer $APEX_DELIVERY_API_KEY"

curl "{base}/partner/orders?reference=CMD-1001" \\
  -H "Authorization: Bearer $APEX_DELIVERY_API_KEY"`,
  weightPrice: `curl -X POST "{base}/partner/orders/ORDER_ID/weight-price" \\
  -H "Authorization: Bearer $APEX_DELIVERY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "decision": "accept", "total_millimes": TOTAL_MILLIMES }'`,
  webhookBody: `POST /livraison HTTP/1.1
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
    "reference": "CMD-1001",
    "status": "received",
    "previous_status": null,
    "test": true
  }
}`,
  webhookPriceBody: `{
  "type": "order.weight_price_changed",
  "timestamp": "2027-01-15T14:00:00Z",
  "data": {
    "order_id": "8a1c5b2e-3d4f-4a6b-9c7d-1e2f3a4b5c6d",
    "tracking_number": "FG-7K4M-2QXP",
    "reference": "CMD-1001",
    "test": false
  }
}`,
  verifyNode: `const crypto = require("node:crypto");
const http = require("node:http");

// Do not start without the secret: with an empty key, anyone could sign a message.
const secret = process.env.APEX_DELIVERY_WEBHOOK_SECRET || "";
if (!/^whsec_[A-Za-z0-9+/]{43}=$/.test(secret)) {
  throw new Error("APEX_DELIVERY_WEBHOOK_SECRET is missing or malformed");
}
const key = Buffer.from(secret.slice("whsec_".length), "base64"); // 32 bytes

// rawBody: the body exactly as received, before any JSON parsing.
function verifyWebhook(headers, rawBody) {
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signatures = headers["webhook-signature"];
  if (!id || !timestamp || !signatures) return false;
  // Refuse a message whose time is more than 5 minutes away.
  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300)) return false;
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

// A real shop saves to its database, with the webhook-id as a unique key.
const saved = new Map();

http
  .createServer((request, response) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size <= 100_000) chunks.push(chunk); // Never keep more than 100 kB.
    });
    request.on("end", () => {
      if (size > 100_000) return response.writeHead(413).end();
      const rawBody = Buffer.concat(chunks);
      if (!verifyWebhook(request.headers, rawBody)) return response.writeHead(400).end();
      const id = request.headers["webhook-id"];
      if (saved.has(id)) return response.writeHead(200).end();
      saved.set(id, JSON.parse(rawBody.toString("utf8"))); // Save first,
      response.writeHead(200).end(); // then answer.
      // Do long work later, from what you saved.
      const { type, data } = saved.get(id);
      console.log(type, data.tracking_number); // Read the order to know where it stands.
    });
  })
  .listen(3000);`,
  verifyPhp: `<?php
// The key is the 32 bytes after whsec_. Without it, process nothing: with an empty key,
// anyone could sign a message.
$secret = (string) getenv('APEX_DELIVERY_WEBHOOK_SECRET');
$key = strncmp($secret, 'whsec_', 6) === 0 ? base64_decode(substr($secret, 6), true) : false;
if ($key === false || strlen($key) !== 32) {
    http_response_code(500);
    exit;
}

// $body: the body exactly as received, before any JSON decoding.
function verify_webhook(string $key, array $headers, string $body): bool
{
    $id = $headers['webhook-id'] ?? '';
    $timestamp = $headers['webhook-timestamp'] ?? '';
    $signatures = $headers['webhook-signature'] ?? '';
    // Refuse a message whose time is more than 5 minutes away.
    if ($id === '' || !ctype_digit($timestamp) || abs(time() - (int) $timestamp) > 300) {
        return false;
    }
    $expected = 'v1,' . base64_encode(hash_hmac('sha256', "$id.$timestamp.$body", $key, true));
    foreach (explode(' ', $signatures) as $signature) {
        if (hash_equals($expected, $signature)) {
            return true;
        }
    }
    return false;
}

$body = file_get_contents('php://input', false, null, 0, 100001);
if (strlen($body) > 100000) {
    http_response_code(413); // Our messages are far smaller.
    exit;
}
$headers = [
    'webhook-id' => $_SERVER['HTTP_WEBHOOK_ID'] ?? '',
    'webhook-timestamp' => $_SERVER['HTTP_WEBHOOK_TIMESTAMP'] ?? '',
    'webhook-signature' => $_SERVER['HTTP_WEBHOOK_SIGNATURE'] ?? '',
];
if (!verify_webhook($key, $headers, $body)) {
    http_response_code(400);
    exit;
}
// A real shop saves to its database, with the webhook-id as a unique key.
// This sample keeps one file per message. $folder must be OUTSIDE the public folder: this path is
// right only when the script is directly in the public folder, so change it if yours is deeper.
$folder = dirname(__DIR__) . '/livraison-events';
$file = $folder . '/' . hash('sha256', $headers['webhook-id']) . '.json';
if (!is_file($file)) {
    // Write then rename, so a crash never leaves half a message that looks saved.
    if (
        (!is_dir($folder) && !mkdir($folder, 0700) && !is_dir($folder))
        || file_put_contents("$file.tmp", $body) !== strlen($body)
        || !rename("$file.tmp", $file)
    ) {
        http_response_code(500); // Not saved: Apex Delivery will send it again.
        exit;
    }
}
http_response_code(200);
// Do long work later (a queue or a cron job), from what you saved.`,
  webhookManage: `curl "{base}/partner/webhooks" \\
  -H "Authorization: Bearer $APEX_DELIVERY_API_KEY"

curl -X POST "{base}/partner/webhooks" \\
  -H "Authorization: Bearer $APEX_DELIVERY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "url": "https://boutique.example/livraison" }'

curl -X DELETE "{base}/partner/webhooks/WEBHOOK_ID" \\
  -H "Authorization: Bearer $APEX_DELIVERY_API_KEY"`,
} as const;
