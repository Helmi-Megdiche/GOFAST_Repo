import { beforeEach, describe, expect, it, vi } from "vitest";
import type { components } from "@fastgo/contract";
import { useMemoryStorage } from "../storage";
import type { Session } from "../data/session";
import { createApiClient } from "./client";
import { AuthRequiredError, NetworkError, ServerError } from "./errors";
import { createApiHome } from "./home";

/** GH-149: C01 on the real API. Fake fetch, no network. Fake names only. */

type Order = components["schemas"]["Order"];
type Parcel = components["schemas"]["OrderParcel"];
type Me = components["schemas"]["Me"];

const SESSION = { accountId: "acc-1", userId: "usr-1" } as unknown as Session;
const OPEN = "received,confirmed,assigned,pickup_failed,picked_up,in_transit";
const ENDED = "delivered,partially_delivered,returned,lost";

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const fault = (code: string) => ({ error: { code, message: "x", fields: [], trace_id: "tr-9" } });

const ME: Me = {
  account_id: "acc-1",
  user_id: "usr-1",
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: true,
  email_verified: false,
  password_set: true,
  name: "Nour Hamdi",
  phone: "+21655123456",
  email: null,
  google: false,
  locale: "fr",
  notifications: { sms: true, email: false, offers: false },
  suspended: false,
};

const parcel = (over: Partial<Parcel> = {}): Parcel => ({
  id: "p1",
  index: 1,
  barcode: "BC-1",
  type: "medium",
  weight_declared_g: 1500,
  weight_measured_g: null,
  weight_tolerance_g: 500,
  proof_level: "codeOrPhotoWithPosition",
  proof_at: null,
  status: "to_collect",
  attempts: 0,
  cod_millimes: 0,
  ...over,
});

const order = (over: Partial<Order> = {}): Order => ({
  id: "0b6f7f0e-1111-4222-8333-444455556666",
  tracking_number: "FG-7B2D-0001",
  address_unconfirmed: false,
  departure: { zone_id: "z1", zone_name: "Tunis" },
  arrival: { zone_id: "z2", zone_name: "Sfax" },
  pickup_slot: { start_at: "2026-11-11T08:00:00Z", end_at: "2026-11-11T10:00:00Z" },
  status: "confirmed",
  service: "express",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  fragile: false,
  total_millimes: 12500,
  cod_total_millimes: 0,
  lines: [{ kind: "base", unit_millimes: 12500, count: 1, millimes: 12500 }],
  created_at: "2026-11-10T08:00:00Z",
  eta_at: null,
  sender: { name: "Amel Test", phone: "+21698000001", address: "1 rue A", city: "Tunis" },
  recipient: { name: "Rim Test", phone: "+21698000002", address: "2 rue B", city: "Sfax" },
  parcels: [parcel()],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "free", fee_millimes: null },
  ...over,
});

const page = (items: Order[], next_cursor: string | null = null) =>
  json(200, { items, next_cursor });

type Call = { path: string; search: URLSearchParams };
type Replies = {
  me?: () => Response;
  open?: (call: Call) => Response;
  ended?: (call: Call) => Response;
  balance?: () => Response;
};

function setup(replies: Replies = {}) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    const call = { path: url.pathname, search: url.searchParams };
    calls.push(call);
    if (call.path === "/v1/me") return replies.me?.() ?? json(200, ME);
    if (call.path === "/v1/me/balance")
      return (
        replies.balance?.() ?? json(200, { return_balance_millimes: 0, amount_due_millimes: 0 })
      );
    const asked = call.search.getAll("status").join(",");
    if (asked === OPEN) return replies.open?.(call) ?? page([]);
    if (asked === ENDED) return replies.ended?.(call) ?? page([]);
    return json(400, fault("VALIDATION_FAILED"));
  });
  const home = createApiHome(createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" }));
  const lists = (statuses: string) =>
    calls.filter((c) => c.search.getAll("status").join(",") === statuses);
  return { home, calls, lists };
}

beforeEach(() => useMemoryStorage());

describe("api home adapter (C01, GH-149)", () => {
  it("a name the API no longer holds gives no first name", async () => {
    const { home } = setup({ me: () => json(200, { ...ME, name: null }) });
    expect((await home.getDashboard(SESSION)).firstName).toBe("");
  });

  it("ESP-03 C01 an account with no order sends four requests: me, the balance and the two filtered lists", async () => {
    const { home, calls, lists } = setup();
    const dash = await home.getDashboard(SESSION);
    expect(dash).toEqual({
      firstName: "Nour",
      inProgress: [],
      lastDeliveries: [],
      amountDueMillimes: 0,
    });
    expect(calls).toHaveLength(4);
    expect(calls.map((c) => c.path)).toContain("/v1/me/balance");
    expect(lists(OPEN)[0]?.search.get("limit")).toBe("100");
    expect(lists(ENDED)[0]?.search.get("limit")).toBe("3");
  });

  it("ESP-03 C01 the amount to settle is amount_due, not the return balance", async () => {
    const { home } = setup({
      balance: () => json(200, { return_balance_millimes: 4000, amount_due_millimes: 24000 }),
    });
    expect((await home.getDashboard(SESSION)).amountDueMillimes).toBe(24000);
  });

  it("follows the next page of the orders in progress, never of the last deliveries", async () => {
    const { home, lists } = setup({
      open: (c) =>
        c.search.get("cursor")
          ? page([order({ tracking_number: "FG-7B2D-0002" })])
          : page([order()], "c2"),
      ended: () => page([order({ status: "delivered", tracking_number: "FG-7B2D-0009" })], "more"),
    });
    const dash = await home.getDashboard(SESSION);
    expect(dash.inProgress.map((o) => o.code)).toEqual(["FG-7B2D-0001", "FG-7B2D-0002"]);
    expect(lists(OPEN)[1]?.search.get("cursor")).toBe("c2");
    expect(lists(ENDED)).toHaveLength(1);
  });

  it("maps a row and counts the parcels that are not canceled", async () => {
    const { home } = setup({
      open: () =>
        page([
          order({
            parcels: [
              parcel(),
              parcel({ id: "p2", index: 2 }),
              parcel({ id: "p3", index: 3, status: "canceled" }),
            ],
          }),
        ]),
    });
    const [row] = (await home.getDashboard(SESSION)).inProgress;
    expect(row).toEqual({
      code: "FG-7B2D-0001",
      recipientName: "Rim Test",
      service: "express",
      status: "confirmed",
      createdAt: "2026-11-10T08:00:00Z",
      totalMillimes: 12500,
      codTotalMillimes: 0,
      parcelCount: 2,
      returning: 0,
    });
  });

  it("R501: counts the parcels that go back once nothing is left to deliver", async () => {
    const parcels = [parcel(), parcel({ id: "p2", index: 2 })];
    const { home } = setup({
      open: () =>
        page([
          order({
            status: "in_transit",
            parcels: [
              { ...parcels[0]!, status: "handed_over" },
              { ...parcels[1]!, status: "returning" },
            ],
          }),
        ]),
    });
    expect((await home.getDashboard(SESSION)).inProgress[0]!.returning).toBe(1);
  });

  it("passes an ETA the API gives and has no etaUtc key when it is null (RV-28)", async () => {
    const { home } = setup({
      open: () =>
        page([order(), order({ tracking_number: "FG-7B2D-0002", eta_at: "2026-11-10T12:00:00Z" })]),
    });
    const [without, withEta] = (await home.getDashboard(SESSION)).inProgress;
    expect(without).not.toHaveProperty("etaUtc");
    expect(withEta?.etaUtc).toBe("2026-11-10T12:00:00Z");
  });

  it("drops a row whose status was not asked (RV-32)", async () => {
    const { home } = setup({
      open: () => page([order({ status: "delivered" })]),
      ended: () => page([order({ status: "canceled" })]),
    });
    const dash = await home.getDashboard(SESSION);
    expect(dash.inProgress).toEqual([]);
    expect(dash.lastDeliveries).toEqual([]);
  });

  it.each(["me", "open", "ended", "balance"] as const)(
    "a 401 on %s asks to sign in",
    async (which) => {
      const { home } = setup({ [which]: () => json(401, fault("AUTH_REQUIRED")) });
      await expect(home.getDashboard(SESSION)).rejects.toBeInstanceOf(AuthRequiredError);
    },
  );

  it.each(["me", "open", "ended", "balance"] as const)(
    "a 500 on %s fails the whole screen",
    async (which) => {
      const { home } = setup({ [which]: () => json(500, fault("INTERNAL_ERROR")) });
      await expect(home.getDashboard(SESSION)).rejects.toBeInstanceOf(ServerError);
    },
  );

  it("a cut connection is a NetworkError", async () => {
    const { home } = setup({
      open: () => {
        throw new TypeError("cut");
      },
    });
    await expect(home.getDashboard(SESSION)).rejects.toBeInstanceOf(NetworkError);
  });
});
