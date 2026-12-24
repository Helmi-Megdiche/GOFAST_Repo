import { createApiClient } from "./client";
import { AuthRequiredError } from "./errors";

/** Tells the Android app's native fetch to answer bytes (packages/native/src/native-fetch.ts). */
export const BINARY_ACCEPT = "application/octet-stream";
/** A file may be several MB on a slow mobile link. */
export const FILE_TIMEOUT_MS = 60_000;

/** The API answered, but not with the file. */
export class FileError extends Error {
  constructor(readonly status: number) {
    super("file");
    this.name = "FileError";
  }
}

/** A file behind the session: the Android app has no cookie for a link or an `<img>` on `/v1`. */
export async function fetchApiFile(
  path: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<Blob> {
  if (!path.startsWith("/v1/")) throw new Error("not an API path");
  const { GET } = createApiClient({ timeoutMs: FILE_TIMEOUT_MS });
  // The path is the server's own link, not one of the contract's templates.
  const get = GET as unknown as (
    path: string,
    init: object,
  ) => Promise<{ data?: Blob; response: Response }>;
  const { data, response } = await get(path, {
    parseAs: "blob",
    headers: { Accept: BINARY_ACCEPT },
    signal,
  });
  if (response.status === 401) throw new AuthRequiredError();
  if (!response.ok || !data) throw new FileError(response.status);
  return data;
}
