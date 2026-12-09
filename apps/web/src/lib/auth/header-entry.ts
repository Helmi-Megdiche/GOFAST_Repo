import { homeFor, type Session } from "../data/session";

/**
 * The header's account entry (N8): "Connexion" without a session, "Mon compte" with one, going to
 * the client or pro space. `undefined` is the server render and hydration: the static pages ship
 * "Connexion", and the same link changes once the browser session is read.
 */
export function headerEntry(session: Session | null | undefined): {
  label: "signIn" | "account";
  href: "/connexion" | "/compte" | "/pro";
} {
  return session
    ? { label: "account", href: homeFor(session) }
    : { label: "signIn", href: "/connexion" };
}
