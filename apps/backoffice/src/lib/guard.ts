import { safeNext } from "@fastgo/domain";
import { PAGES_FOR_ALL, canOpen, isShellRole, itemOfSlug, landingSlug, pathOf } from "./nav";

/** The part of `Me` the guard reads. */
export type MeLike = { kind: string; role: string | null; name?: string | null };

export type Target = { kind: "landing" } | { kind: "slug"; slug: string };

export type Decision =
  | { action: "signIn" }
  | { action: "refuse" }
  | { action: "noRole" }
  | { action: "noAccess" }
  | { action: "notFound" }
  | { action: "allow" }
  | { action: "landing"; slug: string };

/**
 * What the shell shows, from GET /v1/me (null = 401). The API checks again on every call: this only decides what the browser offers.
 * - no session: the sign-in page;
 * - not a staff account, or a driver: the session is closed and the sign-in page says so neutrally;
 * - a staff account with no back-office role (null, unknown): the "no role yet" page (hr has two screens, HR and the documents, DR36, DR31);
 * - a screen the role may not see: "no access" in place;
 * - "/": the landing page of the role.
 */
export function guardDecision(me: MeLike | null, target: Target): Decision {
  if (me === null) return { action: "signIn" };
  if (me.kind !== "staff" || me.role === "driver") return { action: "refuse" };
  if (!isShellRole(me.role)) return { action: "noRole" };
  if (target.kind === "landing") return { action: "landing", slug: landingSlug(me.role) };
  if (itemOfSlug(target.slug) === undefined && !PAGES_FOR_ALL.includes(target.slug))
    return { action: "notFound" };
  return canOpen(me.role, target.slug) ? { action: "allow" } : { action: "noAccess" };
}

/**
 * Where A00 goes after a sign-in: `?next=` only when it is a same-site path on or below a screen the role may open, with its query (the
 * filters) and without its fragment; otherwise the landing page. The path has no language (the router adds it).
 *
 * Everything is read from the output of `safeNext`, so the dot segments are already resolved: the screen judged here is the one the router
 * opens. The result starts with "/" and the slug of a screen, so it is never "//host".
 */
export function afterSignInPath(
  role: Parameters<typeof landingSlug>[0],
  next: string | null | undefined,
): string {
  const landing = pathOf(landingSlug(role));
  if (typeof next !== "string" || next === "") return landing;
  const [address = ""] = safeNext(next).split("#");
  const at = address.indexOf("?");
  const path = (at < 0 ? address : address.slice(0, at)).replace(/\/+$/, "");
  const query = at < 0 ? "" : address.slice(at);
  const slug = path.split("/")[1] ?? "";
  return canOpen(role, slug) ? `${path}${query}` : landing;
}
