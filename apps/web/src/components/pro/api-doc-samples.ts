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
} as const;
