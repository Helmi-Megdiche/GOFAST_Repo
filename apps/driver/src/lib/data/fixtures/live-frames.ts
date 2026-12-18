/**
 * LIVE3: frames of /v1/live as the server sends them (fake ids). `ready` and `heartbeat` are LIVE1's frames (apps/api live.int.test.ts);
 * the `driver.mission` data is the payload the 0061 trigger writes for an app offer (apps/api offer-timeouts.int.test.ts "T42 LIVE3"),
 * framed by the gateway (`id` = the outbox row, `at` = its time).
 */
export const LIVE_READY = JSON.stringify({
  type: "ready",
  at: "2026-12-18T20:30:00.000Z",
  heartbeat_seconds: 25,
});
export const LIVE_HEARTBEAT = JSON.stringify({ type: "heartbeat", at: "2026-12-18T20:30:25.000Z" });
export const LIVE_RESYNC = JSON.stringify({ type: "resync", at: "2026-12-18T20:31:00.000Z" });
export const LIVE_OFFER = JSON.stringify({
  type: "event",
  id: "5f0c8a52-3c1e-4c8e-9d6a-0b7f4e2a9c11",
  name: "driver.mission",
  at: "2026-12-18T20:30:05.120Z",
  data: {
    mission_id: "0d3e6b7a-1f42-4c55-8a0e-2b9d6c4f7e10",
    kind: "pickup",
    status: "proposed",
    expires_at: "2026-12-18T20:32:05.120Z",
  },
});
export const LIVE_EXPIRED = JSON.stringify({
  type: "event",
  id: "9a1d2e33-7b4f-4a8c-b2d1-6e5f4c3b2a10",
  name: "driver.mission",
  at: "2026-12-18T20:32:06.000Z",
  data: {
    mission_id: "0d3e6b7a-1f42-4c55-8a0e-2b9d6c4f7e10",
    kind: "pickup",
    status: "expired",
    expires_at: "2026-12-18T20:32:05.120Z",
  },
});
/** A back-office event (LIVE2): the driver never receives it, and the app ignores a name it does not know. */
export const LIVE_OTHER = JSON.stringify({
  type: "event",
  id: "1b2c3d4e-5f60-4718-9a0b-c1d2e3f4a5b6",
  name: "order.status",
  at: "2026-12-18T20:30:07.000Z",
  data: { order_id: "0d3e6b7a-1f42-4c55-8a0e-2b9d6c4f7e99" },
});
