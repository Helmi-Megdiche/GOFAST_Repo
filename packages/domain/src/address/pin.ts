/**
 * CMD-02 (GH-163): the map pin of an address on the API. `x` is the longitude and `y` the latitude
 * (WGS84), as the contract's `pin`. A mock pin is a position from 0 to 1 and is never one of these.
 */
export type Pin = { x: number; y: number };

/** The box of Tunisia: the map's limits, and what tells a real pin from a mock one. */
export const TUNISIA_BOUNDS = { minLng: 7.4, maxLng: 11.7, minLat: 30.2, maxLat: 37.6 } as const;

export function isMapPin(pin: Pin | null | undefined): pin is Pin {
  return (
    pin != null &&
    pin.x >= TUNISIA_BOUNDS.minLng &&
    pin.x <= TUNISIA_BOUNDS.maxLng &&
    pin.y >= TUNISIA_BOUNDS.minLat &&
    pin.y <= TUNISIA_BOUNDS.maxLat
  );
}

const sixDecimals = (value: number) => Math.round(value * 1e6) / 1e6;

/** About 10 cm: what is stored and sent. */
export const roundPin = (pin: Pin): Pin => ({ x: sixDecimals(pin.x), y: sixDecimals(pin.y) });

export function samePin(a: Pin | null | undefined, b: Pin | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.x === b.x && a.y === b.y;
}
