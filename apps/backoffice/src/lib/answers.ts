// The shape of the answers of the back-office reads and steps (INV5, MER9): a cut or a timeout is `unavailable`, a 401 asks the session to read
// again, a 403 is the no-access page, a refusal is named so the screen shows its own translated message.

export type Failure = { status: "unauthorized" | "forbidden" | "unavailable" };
export type ListAnswer<T> =
  { status: "ok"; items: T[]; nextCursor: string | null } | { status: "rejected" } | Failure;
export type OneAnswer<T> = { status: "ok"; item: T } | { status: "notFound" } | Failure;
export type StepAnswerOf<T, R extends string> =
  | { status: "ok"; item: T }
  | { status: "refused"; refusal: R }
  | { status: "unauthorized" | "unavailable" };

export const failureOf = (code: number): Failure["status"] =>
  code === 401 ? "unauthorized" : code === 403 ? "forbidden" : "unavailable";

export function listAnswer<T>(
  response: Response,
  data: { items: T[]; next_cursor: string | null } | undefined,
): ListAnswer<T> {
  if (response.ok && data) return { status: "ok", items: data.items, nextCursor: data.next_cursor };
  if (response.status === 400) return { status: "rejected" };
  return { status: failureOf(response.status) };
}

/** One object read by id: an unknown or malformed id is "not found". */
export async function readOne<T>(
  send: () => Promise<{ data?: T; response: Response }>,
): Promise<OneAnswer<T>> {
  try {
    const { data, response } = await send();
    if (response.ok && data !== undefined) return { status: "ok", item: data };
    if (response.status === 404 || response.status === 400) return { status: "notFound" };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** One step (a write): `refusalOf` names the refusal from status, code and reason; `null` is not a refusal (a 5xx). */
export async function sendStep<T, R extends string>(
  send: () => Promise<{ data?: T; error?: unknown; response: Response }>,
  refusalOf: (status: number, body: unknown) => R | null,
): Promise<StepAnswerOf<T, R>> {
  try {
    const { data, error, response } = await send();
    if (response.ok && data !== undefined) return { status: "ok", item: data };
    if (response.status === 401) return { status: "unauthorized" };
    const refusal = refusalOf(response.status, error);
    return refusal ? { status: "refused", refusal } : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}
