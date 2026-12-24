let turns = 0;

/** The driver signed in on this phone left: signed out, session over, or another one signed in. */
export function endTurn(): void {
  turns += 1;
}

/**
 * GH-143: call it before a request; the returned function says whether the driver who asked has left since. The API client drops such
 * an answer, so it can neither bring the driver before back nor end the session of the next one.
 */
export function whoAsked(): () => boolean {
  const at = turns;
  return () => turns !== at;
}
