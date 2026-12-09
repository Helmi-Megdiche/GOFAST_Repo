/**
 * Navigation links of a mission (LIV-04): Google Maps and Waze, from coordinates only. No name, no phone and no address text goes into
 * a URL that leaves the app. A stop without usable coordinates has no link (the screen says so).
 */
type Point = { latitude: number | null; longitude: number | null };

/** Six decimals (about 10 cm): never an exponent ("1e-7"), and no "-0.000000". */
const fixed = (value: number): string => {
  const text = value.toFixed(6);
  return text === "-0.000000" ? "0.000000" : text;
};

/** The coordinates as `lat,lng`, or null when one is missing or out of range. */
function coordinates({ latitude, longitude }: Point): string | null {
  if (latitude === null || longitude === null) return null;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return `${fixed(latitude)},${fixed(longitude)}`;
}

export function googleMapsUrl(point: Point): string | null {
  const at = coordinates(point);
  return at === null ? null : `https://www.google.com/maps/dir/?api=1&destination=${at}`;
}

export function wazeUrl(point: Point): string | null {
  const at = coordinates(point);
  return at === null ? null : `https://waze.com/ul?ll=${at}&navigate=yes`;
}
