let turns = 0;

/**
 * What was asked before is about an older session: the driver signed out, the session ended, or somebody signed in (#575, the same
 * driver too). A read that only finds the session does not end the turn: it would lose the answer of a sign-in in flight.
 */
export function endTurn(): void {
  turns += 1;
}

/**
 * GH-143: call it before a request; the returned function says whether the turn has ended since. The API client drops such an answer,
 * so it can neither bring the driver before back nor end a session opened since.
 */
export function whoAsked(): () => boolean {
  const at = turns;
  return () => turns !== at;
}
