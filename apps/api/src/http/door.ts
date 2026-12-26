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
