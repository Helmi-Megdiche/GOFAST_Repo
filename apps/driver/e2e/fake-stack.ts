import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { loadContractChecker } from "@fastgo/contract/check";
import { driverCsp } from "../scripts/csp";

/**
 * ZC2: the driver image and the API in one small server, for the specs that need a service worker: they cannot fake `/v1` with
 * `page.route`, and they must really lose the server. It serves the API-mode build (`dist-e2e-api`) like infra/docker/driver.Caddyfile
 * and answers `/v1` itself; every answer is checked against the contract. `stop()` closes the port and every socket, `start()` takes the
 * same port again. All data is fake.
 */
const DIST = path.resolve(import.meta.dirname, "../dist-e2e-api");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};

export const MANAGER_PHONE = "+21620000000";

export const NEW_BUILD_META = 'meta[name="fg-build"]';

export type FakeDriver = {
  id: string;
  firstName: string;
  pin: string;
  /** The pickup name of this driver's one accepted mission. */
  shop: string;
  trackingCode: string;
  missionId: string;
};

export const FIRST: FakeDriver = {
  id: "22222222-2222-4222-8222-222222222222",
  firstName: "Sami",
  pin: "2468",
  shop: "Boutique Essai",
  trackingCode: "FG-7K4M-2QXP",
  missionId: "33333333-3333-4333-8333-333333333333",
};
export const SECOND: FakeDriver = {
  id: "44444444-4444-4444-8444-444444444444",
  firstName: "Amine",
  pin: "1357",
  shop: "Magasin Exemple",
  trackingCode: "FG-3H8N-5RTW",
  missionId: "55555555-5555-4555-8555-555555555555",
};

const stop = (name: string) => ({
  name,
  street: "Avenue Test",
  zone_id: "66666666-6666-4666-8666-666666666666",
  zone_name: "Tunis Ville",
  note: null,
  latitude: 36.8,
  longitude: 10.18,
  window: null,
});

const mission = (driver: FakeDriver, arrived: boolean) => ({
  id: driver.missionId,
  order_id: "77777777-7777-4777-8777-777777777777",
  tracking_number: driver.trackingCode,
  kind: "pickup",
  status: arrived ? "arrived" : "accepted",
  offered_at: new Date(Date.now() - 600_000).toISOString(),
  expires_at: null,
  arrived_at: arrived ? new Date().toISOString() : null,
  finished_at: null,
  service: "express",
  pickup: stop(driver.shop),
  delivery: stop("Client Fictif"),
  parcels: {
    count: 1,
    size: "small",
    weight_grams: 1000,
    items: [
      {
        parcel_id: "88888888-8888-4888-8888-888888888888",
        barcode: `${driver.trackingCode}-1`,
        offline_check: null,
        agent_validation: null,
        outcome: null,
      },
    ],
  },
  cash_to_collect_millimes: 48_500,
  can_call: false,
  proof_level: "codeOrPhotoWithPosition",
});

export type Write = { method: string; path: string; body: unknown };

type Reply = { status: number; data?: unknown; headers?: Record<string, string> };

const failure = (status: number, code: string, name = "request", reason = "invalid"): Reply => ({
  status,
  data: { error: { code, message: "x", fields: [{ name, reason }], trace_id: "tr-1" } },
});

export async function createFakeStack() {
  if (!existsSync(path.join(DIST, "index.html")))
    throw new Error("dist-e2e-api is not built (see playwright.config.ts)");
  const contract = loadContractChecker();
  const writes: Write[] = [];
  const problems: string[] = [];
  const sockets = new Set<Socket>();
  const sessions = new Map<string, FakeDriver>();
  const arrived = new Set<string>();
  let nextSession = 0;
  /** AL20: the PINs changed since the start, and when (`pin_changed_at`). */
  const pins = new Map<string, { pin: string; at: string }>();
  const pinOf = (driver: FakeDriver) => pins.get(driver.id)?.pin ?? driver.pin;
  let deployed = false;
  let server: Server;
  let port = 0;

  const driverOf = (request: IncomingMessage) => {
    const token = /(?:^|;\s*)fg_session=([^;]+)/.exec(request.headers.cookie ?? "")?.[1];
    return token === undefined ? undefined : sessions.get(token);
  };
  const me = (driver: FakeDriver) => ({
    driver_id: driver.id,
    first_name: driver.firstName,
    on_duty: true,
    manager_phone: MANAGER_PHONE,
    pin_changed_at: pins.get(driver.id)?.at ?? null,
  });

  function api(request: IncomingMessage, url: URL, body: unknown): Reply | null {
    const route = `${request.method} ${url.pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "{id}")}`;
    if (route === "GET /v1/driver/devices/{id}")
      return { status: 200, data: { first_name: FIRST.firstName, locked_until: null } };
    if (route === "POST /v1/driver/sessions") {
      const pin = (body as { pin?: string }).pin;
      const driver = [FIRST, SECOND].find((d) => pinOf(d) === pin);
      if (!driver) return failure(401, "AUTH_REQUIRED", "pin", "invalidCredentials");
      const token = `s${++nextSession}`;
      sessions.set(token, driver);
      return {
        status: 201,
        data: { ...me(driver), session_token: null },
        headers: { "set-cookie": `fg_session=${token}; HttpOnly; Path=/; SameSite=Lax` },
      };
    }
    // #32: public, no session.
    if (route === "POST /v1/client-errors") return { status: 204 };
    const driver = driverOf(request);
    const known = [
      "GET /v1/driver/session",
      "DELETE /v1/sessions",
      "PUT /v1/driver/pin",
      "GET /v1/driver/duty",
      "GET /v1/missions",
      "GET /v1/missions/{id}/chat",
      "GET /v1/cash-sessions",
      "GET /v1/driver/history",
      "GET /v1/driver/planning",
      "GET /v1/driver/vehicle",
      "POST /v1/positions",
      "POST /v1/missions/{id}/events",
    ];
    if (!known.includes(route)) return null;
    if (!driver) return failure(401, "AUTH_REQUIRED");
    const now = new Date().toISOString();
    switch (route) {
      case "GET /v1/driver/session":
        return { status: 200, data: me(driver) };
      case "PUT /v1/driver/pin": {
        const { current_pin, new_pin } = body as { current_pin: string; new_pin: string };
        if (current_pin !== pinOf(driver))
          return failure(422, "RULE_REFUSED", "current_pin", "wrong");
        pins.set(driver.id, { pin: new_pin, at: now });
        return { status: 204 };
      }
      case "DELETE /v1/sessions":
        sessions.clear();
        return { status: 204 };
      case "GET /v1/driver/duty":
        return { status: 200, data: { on_duty: true, since: "2026-12-09T08:00:00.000Z" } };
      case "GET /v1/missions": {
        const statuses = url.searchParams.getAll("status");
        const row = mission(driver, arrived.has(driver.missionId));
        return {
          status: 200,
          data: {
            items: statuses.includes(row.status) ? [row] : [],
            next_cursor: null,
            server_time: now,
          },
        };
      }
      case "GET /v1/missions/{id}/chat":
        return { status: 200, data: { state: "open", unread: 0, messages: [] } };
      case "GET /v1/cash-sessions":
        return { status: 200, data: { items: [], next_cursor: null } };
      case "GET /v1/driver/history":
        return {
          status: 200,
          data: {
            month: now.slice(0, 7),
            first_month: now.slice(0, 7),
            last_month: now.slice(0, 7),
            week: null,
            missions: 0,
            succeeded: 0,
            deliveries_timed: 0,
            deliveries_on_time: 0,
            ratings: 0,
            stars_total: 0,
            days: [],
          },
        };
      case "GET /v1/driver/planning":
        return { status: 200, data: { days: [] } };
      case "GET /v1/driver/vehicle":
        return {
          status: 200,
          data: {
            vehicle: { kind: "moto", plate: "123 TU 4567" },
            papers: ["licence", "insurance", "inspection"].map((paper) => ({
              paper,
              state: "ok",
              until: "2099-01-01",
              days_left: 26_000,
              to_renew: false,
              blocks_missions: false,
            })),
          },
        };
      case "POST /v1/positions":
        return {
          status: 200,
          data: { recorded: (body as { items: unknown[] }).items.length, ignored: 0 },
        };
      default:
        arrived.add(driver.missionId);
        return { status: 200, data: mission(driver, true) };
    }
  }

  function file(pathname: string): { status: number; type: string; body: Buffer; cache: string } {
    const found = (name: string) => {
      const full = path.join(DIST, name);
      return full.startsWith(DIST) && existsSync(full) && statSync(full).isFile() ? full : null;
    };
    const named = /\.[^/]*$/.test(pathname) || pathname.startsWith("/assets/");
    const full = named ? found(pathname) : (found(pathname) ?? found("index.html"));
    if (!full)
      return {
        status: 404,
        type: "text/plain",
        body: Buffer.from("404 Not Found"),
        cache: "no-cache",
      };
    let body = readFileSync(full);
    if (deployed && full.endsWith("index.html"))
      body = Buffer.from(
        body.toString("utf8").replace("</head>", '<meta name="fg-build" content="next"></head>'),
      );
    if (deployed && full.endsWith("sw.js"))
      body = Buffer.from(
        body
          .toString("utf8")
          .replace(/const CACHE = PREFIX \+ "([^"]*)"/, 'const CACHE = PREFIX + "$1-next"'),
      );
    return {
      status: 200,
      type: TYPES[path.extname(full)] ?? "application/octet-stream",
      body,
      cache: pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    };
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://fake");
    if (url.pathname !== "/v1" && !url.pathname.startsWith("/v1/")) {
      const answer = file(decodeURIComponent(url.pathname));
      response.writeHead(answer.status, {
        "content-type": answer.type,
        "cache-control": answer.cache,
        "content-security-policy": driverCsp(),
      });
      response.end(answer.body);
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body: unknown = text === "" ? undefined : JSON.parse(text);
    const method = request.method ?? "GET";
    if (method !== "GET") writes.push({ method, path: url.pathname, body });
    const answer = api(request, url, body);
    if (answer === null) problems.push(`${method} ${url.pathname}: the fake has no such route`);
    const reply = answer ?? failure(404, "NOT_FOUND");
    if (answer !== null)
      problems.push(
        ...contract.problems({ method, url: url.href, status: reply.status, body: reply.data }),
      );
    response.writeHead(reply.status, {
      ...(reply.data === undefined ? {} : { "content-type": "application/json" }),
      ...reply.headers,
    });
    response.end(reply.data === undefined ? undefined : JSON.stringify(reply.data));
  }

  async function start() {
    server = createServer((request, response) => void handle(request, response));
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    // The live channel is not faked: the app polls.
    server.on("upgrade", (_request, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    port = (server.address() as AddressInfo).port;
  }

  await start();

  return {
    url: `http://127.0.0.1:${port}`,
    /** Every request that changes something, in the order received. */
    writes,
    /** Unknown `/v1` routes and answers off the contract: a spec expects none. */
    problems,
    start,
    async stop() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
    /** The server ends every session: the next read answers 401. */
    endSessions: () => sessions.clear(),
    /** A new version of the app: another sw.js, and an index.html with `NEW_BUILD_META`. */
    deploy: () => {
      deployed = true;
    },
  };
}

export type FakeStack = Awaited<ReturnType<typeof createFakeStack>>;
