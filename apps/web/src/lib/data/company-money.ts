import { ServerError } from "../api/errors";
import type { Session } from "./session";

/** H5, for the mock ports: what the API answers 403 to (a company member who is not an admin) fails here too. */
export function requireMoneyReader(session: Session): void {
  if (session.kind === "merchant" && session.role !== "admin") throw new ServerError(null);
}
