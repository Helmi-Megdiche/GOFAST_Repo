import { getAccountOrder, parcelsOf } from "./account-orders";
import { lookupRecipientLink } from "./recipient-links";
import type { Session } from "./session";

/** SUI-06: the driver of a delivery under way, as C03 and D1 show them. Views and the mock. */
export type DriverPoint = { lat: number; lng: number };

export type DeliveryDriverView = {
  state: "onTheWay" | "none";
  firstName: string | null;
  position: (DriverPoint & { atUtc: string }) | null;
  destination: DriverPoint | null;
  /** SUI-08: a masked call to the driver can be asked now. */
  canCall: boolean;
};

export const NO_DRIVER: DeliveryDriverView = {
  state: "none",
  firstName: null,
  position: null,
  destination: null,
  canCall: false,
};

/** PROVISIONAL (cahier silent): how often the page asks where the driver is. */
export const DRIVER_POLL_MS = 30_000;
/**
 * A position is dropped this long after its answer when no other answer came. Counted from the answer,
 * never from the position's own time: the server gives only fresh points, and this device's clock may be wrong.
 */
export const DRIVER_ANSWER_MAX_AGE_MS = 300_000;

/** Fake places in the centre of Tunis. */
const MOCK_POSITION: DriverPoint = { lat: 36.7992, lng: 10.1797 };
const MOCK_DESTINATION: DriverPoint = { lat: 36.8041, lng: 10.1738 };

const onTheWay = (now: number): DeliveryDriverView => ({
  state: "onTheWay",
  // The first name of the mockups, as the mock rating.
  firstName: "Sami",
  position: { ...MOCK_POSITION, atUtc: new Date(now - 20_000).toISOString() },
  destination: MOCK_DESTINATION,
  canCall: true,
});

/** Mock of GET /v1/orders/{id}/driver: on the way while the order is in transit and no parcel waits after a failure. */
export async function mockOrderDriver(
  session: Session,
  code: string,
  now: number = Date.now(),
): Promise<DeliveryDriverView | null> {
  const order = getAccountOrder(session, code);
  if ("notFound" in order) return null;
  if (order.status !== "in_transit") return NO_DRIVER;
  if (parcelsOf(order.code).some((p) => p.status === "delivery_failed")) return NO_DRIVER;
  return onTheWay(now);
}

/** Mock of GET /v1/recipient-links/{token}/driver, same rule. */
export async function mockRecipientDriver(
  token: string,
  now: number = Date.now(),
): Promise<DeliveryDriverView | null> {
  const result = await lookupRecipientLink(token, now);
  if (result.status !== "found") return null;
  const { status, parcels } = result.link;
  if (status !== "in_transit" || parcels.some((p) => p.status === "delivery_failed"))
    return NO_DRIVER;
  // the recipient's link has no call (SUI-08)
  return { ...onTheWay(now), canCall: false };
}
