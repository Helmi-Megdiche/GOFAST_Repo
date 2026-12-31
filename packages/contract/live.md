# /v1/live: the live channel (LIVE1)

Cahier, technique-api.md: "WebSocket at `/v1/live`, same sessions and rights", "Events: transactional outbox table plus Redis queue",
"API, WebSocket and background jobs in separate processes". The frames are `LiveMessage` in `schemas/live.yaml` (types generated
with the rest of the contract). This file is the protocol around them. Values marked provisional are team choices (LIVE1, 18 Dec 2026).

## Handshake

- `GET /v1/live` with `Upgrade: websocket`, on the same origin as the API. Served by the `ws` process, not the `api` process.
- Sign-in, the same sessions as REST, nothing new:
  - the session cookie (website, back-office, iPhone driver PWA). The `Origin` header must be one of the allowed origins
    (the CSRF list of REST) and, as for REST, the one of the host that was asked (SEC5), because a browser sends the cookie to a WebSocket of another site too;
  - the Android apps, driver (`driverBearer`) and client (`customerBearer`, a private customer only): a browser WebSocket
    cannot set `Authorization`, so the session id goes in the subprotocol list, `Sec-WebSocket-Protocol: fastgo.live.v1, fastgo.bearer.<session id>`. The server answers with
    `fastgo.live.v1` only. As for REST, a bearer session is never accepted as a cookie, nor the reverse. Never in the URL.
    The `Origin` header is not checked for a bearer (the apps' WebView sends `https://localhost`): no browser adds the token
    by itself.
- Every account role may connect; what each session receives is decided per event by its rights.
- Refused before the upgrade, with the usual `ErrorBody` JSON: 401 `AUTH_REQUIRED` (no session, ended session), 403
  `ACCESS_DENIED` (cookie without an allowed `Origin`, a session at the wrong door: staff on a public host, anyone else on the back office's), 429 `TOO_MANY_ATTEMPTS` with `Retry-After` (the person already has 20
  sockets open on this process; PROVISIONAL). Any other path answers 404. A browser cannot read that answer (it
  only sees a close 1006), so after a failed handshake the client makes one REST read of its own session (`GET /v1/me`, or
  `GET /v1/driver/session` in the driver app): a 401 there means sign in again, anything else means retry with the backoff.
- A cookie and a `fastgo.bearer.` subprotocol together: the bearer is read and the cookie is not, as on a REST route that
  takes `driverBearer` or `customerBearer`.

## Frames

- The server sends `ready` first, then `heartbeat` every `heartbeat_seconds` (provisional 25), `event` frames and maybe `resync`.
- The client sends nothing. A frame from the client is ignored; one over 1 KiB closes the socket (1009).
- The server also sends WebSocket pings; a client that misses a pong until the next beat is dropped.

## Rights

- Each event carries, on the server only, who may receive it: staff roles and/or account ids (a merchant's company id covers
  everyone of that company). Never sent to the client.
- Sign-out, a password reset or change, and anything else that deletes the session in Redis close its sockets at once with
  4401 (the session store announces the deleted session on Redis; the `ws` process closes the sockets of that session).
- The session is also checked again at each heartbeat, as a REST request would be: an account closed or suspended, or a
  driver's phone removed, closes with 4401 within one beat (provisional 25 s). A role changed in the meantime applies from
  that check on: the events received follow the new role.

## Reconnect

- Close codes: 1001 the server is stopping, 4401 the session ended (sign in again, do not retry with the same session),
  1009 frame too big. Anything else, or no frame for 2 x `heartbeat_seconds`: reconnect with a backoff (1 s doubling to 30 s,
  with jitter, provisional).
- Nothing is replayed: after `ready` and after `resync` the client reads its state again by REST. Events are at least once;
  ignore an `id` already seen.

## Server side (for the API code)

- A change writes its event into `core.outbox` (topic `live`) in the same transaction as the change: the outbox is the
  durable queue of the cahier. The `worker` process publishes pending `live` rows to Redis pub/sub (channel `fastgo:live`)
  by `created_at`, then marks them processed and empties the payload (0006 grants it `update (payload)`). `created_at` is
  the start of the writing transaction, so two events of different transactions can arrive in either order; a client keys
  on the REST state, not on the order of events. The `ws` process subscribes and fans out to the sockets the event's
  rights cover. Pub/sub for the fan-out (no Redis stream, no replay) is provisional.

## Events of the back office (LIVE2)

The names and their `data` are in `schemas/live.yaml` (`LiveEventName` and one schema per name). Each is written by a database trigger in
the transaction of the change, so every writer emits it:

| Name              | Written when                                 | Received by (provisional, the rights of the REST read)  |
| ----------------- | -------------------------------------------- | ------------------------------------------------------- |
| `order.status`    | a row for the order in `core.status_events`  | agent, operations, logistics, customer_service, admin   |
| `parcel.status`   | a row for a parcel in `core.status_events`   | agent, operations, logistics, customer_service, admin   |
| `mission.status`  | a row for a mission in `core.status_events`  | agent, operations, logistics, admin                     |
| `dispatch.pause`  | `core.auto_dispatch_pauses`: paused, resumed | agent, operations, logistics, admin                     |
| `driver.position` | `core.driver_duty`: newer point, on or off   | agent, operations, logistics, admin                     |
| `alert.created`   | a row in `gestion.staff_alerts`              | its `recipient_role` only, as the RLS read of the table |
| `alert.updated`   | `state` of a row in `gestion.staff_alerts`   | its `recipient_role` only                               |

`parcel.status` is also written, with `from_status` equal to `status`, when a driver asks for a phone validation of a delivery or an agent
gives it (LIV-07; by the two database functions, no row in the history).

A screen that shows the state reads it again by REST on the event (and after `ready` and `resync`); the event says only what changed.

## Events of the driver app (LIVE3)

| Name             | Written when                                                                                                             | Received by                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| `driver.mission` | a mission is created or its `status` changes (trigger on missions), or an agent validates one of its deliveries by phone | the mission's driver (his account) only |

The data is `LiveDriverMission` (`schemas/live.yaml`). The app reads `GET /v1/missions` again on it, so an offer and its countdown (LIV-03,
R303) show at once instead of at the next poll; it keeps a slow poll as a safety net.

The driver's phone being on the channel also feeds the dispatch (R305, `callOnly`, provisional): the `ws` process stamps the phone's own
field `driver_devices.live_seen_at` each time the session is checked (on open and at each heartbeat). That check of the session also
refreshes `last_seen_at`, as for any request of the phone (at most once a minute), so an open channel counts for `notAvailable` and
`DispatchDriver.last_seen_at` too. When the driver's phone (the enrolled one most
recently seen, as for the other reasons) has not had the channel open within `driver_presence_seconds`, an offer would not reach the app in
time: the dispatcher calls the driver (`via: phone`, BO-07).

## Events of the chat (XC4, ESP-07)

| Name             | Written when                                    | Received by                                           |
| ---------------- | ----------------------------------------------- | ----------------------------------------------------- |
| `order.message`  | a row in `core.delivery_messages` (either side) | the account that ordered, or everyone of its company  |
| `driver.message` | the same row                                    | the driver of the delivery mission (his account) only |

The data is `LiveOrderMessage` and `LiveDriverMessage`: ids and which side wrote, never the text. `order.message` is the first event of the
website: its page opens the channel only while the chat is open. Staff receive neither, as they have no read of the chat.

## Events of the claims (BO-12, DR21)

| Name            | Written when                                                                                              | Received by                                                                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claim.changed` | a claim is opened or changes, a message or a note is written, a credit note of a claim is made or changes | management, operations, agent, logistics, customer_service, accountant, admin; a contact request: operations, agent, customer_service and admin only; never a customer |

The data is `LiveClaimChanged`: the claim's reference, nothing else. A15 and A16 read the claim again by REST.
