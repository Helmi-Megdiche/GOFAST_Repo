import { useEffect, useState } from "react";
import { profilePort } from "@/lib/data";
import type { Session } from "@/lib/data/session";

/** Kept in memory between screens, so the name does not blink. Never stored. */
const known = new Map<string, string>();

/** The signed-in person's name, or "" while unknown or when the account has none (a light account). */
export function useName(session: Session | null | undefined): string {
  const [, setLoaded] = useState(0);
  const id = session?.userId;
  useEffect(() => {
    if (!session) return;
    let gone = false;
    profilePort()
      .get(session)
      .then(
        (profile) => {
          known.set(session.userId, profile.name?.trim() ?? "");
          if (!gone) setLoaded((n) => n + 1);
        },
        // Offline or signed out: the screen keeps what it has.
        () => undefined,
      );
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one read per person
  }, [id]);
  return id ? (known.get(id) ?? "") : "";
}
