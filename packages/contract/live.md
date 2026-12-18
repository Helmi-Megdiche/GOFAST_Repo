# /v1/live: the live channel (LIVE1)

Cahier, technique-api.md: "WebSocket at `/v1/live`, same sessions and rights", "Events: transactional outbox table plus Redis queue",
"API, WebSocket and background jobs in separate processes". The frames are `LiveMessage` in `schemas/live.yaml` (types generated
with the rest of the contract). This file is the protocol around them. Values marked provisional are team choices (LIVE1, 18 Dec 2026).

## Handshake

- `GET /v1/live` with `Upgrade: websocket`, on the same origin as the API. Served by the `ws` process, not the `api` process.
- Sign-in, the same sessions as REST, nothing new:
  - the session cookie (website, back-office, iPhone driver PWA). The `Origin` header must be one of the allowed origins
    (the CSRF list of REST), because a browser sends the cookie to a WebSocket of another site too;
  - the Android driver app (`driverBearer`): a browser WebSocket cannot set `Authorization`, so the session id goes in the
    subprotocol list, `Sec-WebSocket-Protocol: fastgo.live.v1, fastgo.bearer.<session id>`. The server answers with
    `fastgo.live.v1` only. As for REST, a bearer session is never accepted as a cookie, nor the reverse. Never in the URL.
- Every account role may connect; what each session receives is decided per event by its rights.
- Refused before the upgrade, with the usual `ErrorBody` JSON: 401 `UNAUTHENTICATED` (no session, ended session), 403
  `ACCESS_DENIED` (cookie without an allowed `Origin`). Any other path answers 404.

## Frames

- The server sends `ready` first, then `heartbeat` every `heartbeat_seconds` (provisional 25), `event` frames and maybe `resync`.
- The client sends nothing. A frame from the client is ignored; one over 1 KiB closes the socket (1009).
- The server also sends WebSocket pings; a client that misses a pong until the next beat is dropped.

## Rights

- Each event carries, on the server only, who may receive it: staff roles and/or account ids (a merchant's company id covers
  everyone of that company). Never sent to the client.
- The session is checked again at each heartbeat (as a REST request would be): signed out, password reset, account closed, phone
  removed or role changed to one that is not covered ends with close code 4401. The role read at that check applies from then on.

## Reconnect

- Close codes: 1001 the server is stopping, 4401 the session ended (sign in again, do not retry with the same session),
  1009 frame too big. Anything else, or no frame for 2 x `heartbeat_seconds`: reconnect with a backoff (1 s doubling to 30 s,
  with jitter, provisional).
- Nothing is replayed: after `ready` and after `resync` the client reads its state again by REST. Events are at least once;
  ignore an `id` already seen.

## Server side (for the API code)

- A change writes its event into `core.outbox` (topic `live`) in the same transaction as the change. The `worker` process
  publishes pending `live` rows to Redis pub/sub (channel `fastgo:live`) in order, then marks them processed and empties the
  payload. The `ws` process subscribes and fans out to the sockets the event's rights cover.
