import { BACKOFFICE_ROLES } from "../auth/sessions.ts";
import type { Role } from "./spec.ts";

/** Written by Caddy on every request it passes on, over whatever the client sent: it says which way the request came in. */
export const DOOR_HEADER = "x-gofast-door";

export type StaffAccess = "any" | "backoffice";
export type Door = "public" | "vpn" | "tunnel";

type Headers = Record<string, string | string[] | undefined>;

/** Null for a missing, repeated (Node joins the values with a comma) or unknown value. */
export function doorOf(headers: Headers): Door | null {
  const value = headers[DOOR_HEADER];
  return value === "public" || value === "vpn" || value === "tunnel" ? value : null;
}

/** Fails closed: with `backoffice`, a request whose door is not known does not let staff in. */
export function staffMayEnter(access: StaffAccess, headers: Headers): boolean {
  if (access === "any") return true;
  const door = doorOf(headers);
  return door === "vpn" || door === "tunnel";
}

/** Back-office roles only: a driver has a staff account but works through the public driver host. */
export function staffRefused(access: StaffAccess, role: Role, headers: Headers): boolean {
  return BACKOFFICE_ROLES.has(role) && !staffMayEnter(access, headers);
}

/**
 * SEC5: a customer's, merchant's or driver's session at a door of the back office. The mirror of `staffRefused`, for what changes
 * something and for the live channel; the back office still reads who is signed in, and signs that person out.
 */
export function customerRefused(role: Role, headers: Headers): boolean {
  const door = doorOf(headers);
  return !BACKOFFICE_ROLES.has(role) && (door === "vpn" || door === "tunnel");
}

/**
 * SEC5 (R102): the Origin of the request is one of ours (`ALLOWED_ORIGINS`) and the one of the door it came through. Each door is a
 * site of its own in Caddy, chosen by the Host the browser asked for, which Caddy passes on: so the origin is the Host's. The website and
 * the driver app are both door `public`, and the Host tells them apart. A request without the door header did not come through Caddy
 * (development, a call inside the stack; its Host may be a proxy's): the list alone decides. SEC9: a scheme and a host have no letter case,
 * and the list holds them in small letters (config.ts).
 */
export function ownOrigin(allowed: readonly string[], headers: Headers): boolean {
  const { host } = headers;
  if (typeof headers.origin !== "string") return false;
  const origin = headers.origin.toLowerCase();
  if (!allowed.includes(origin)) return false;
  if (headers[DOOR_HEADER] === undefined) return true;
  try {
    return new URL(`${new URL(origin).protocol}//${String(host)}`).origin === origin;
  } catch {
    return false;
  }
}
