import { CapacitorHttp, type HttpOptions } from "@capacitor/core";

/**
 * The `fetch` of the API client in the native app (LIV-01): the API has no CORS, so requests go through Capacitor's native HTTP,
 * called explicitly (the global fetch patch stays off). The bearer token goes only to the configured origin, never to a public route.
 * A rejection of the plugin is a lost answer (the client turns it into `NetworkError`). Nothing here logs.
 */
export type NativeFetchOptions = {
  /** `nativeApiOrigin`. Null: every request is rejected and nothing is sent. */
  origin: string | null;
  token: () => string | null;
  http?: Pick<typeof CapacitorHttp, "request">;
};

export function isPublicRoute(method: string, path: string): boolean {
  if (method === "POST")
    return /^\/v1\/driver\/(sessions|registrations|registrations\/code)$/.test(path);
  return method === "GET" && /^\/v1\/driver\/devices\/[^/]+$/.test(path);
}

/** `idempotency-key` to `Idempotency-Key`: Java reads `Content-Type` by that name. */
const headerName = (name: string) => name.replace(/(^|-)[a-z]/g, (part) => part.toUpperCase());

/** In chunks: a photo is several MB, too many arguments for one `fromCharCode`. */
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function createNativeFetch({ origin, token, http = CapacitorHttp }: NativeFetchOptions) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (origin === null || url.origin !== origin) throw new TypeError("not the API origin");

    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[headerName(name)] = value;
    });
    const bearer = token();
    if (isPublicRoute(request.method, url.pathname)) delete headers.Authorization;
    // A header the caller set wins: it ends an older session after a new sign-in.
    else if (bearer !== null) headers.Authorization ??= `Bearer ${bearer}`;

    const options: HttpOptions = {
      url: request.url,
      method: request.method,
      headers,
      disableRedirects: true,
      connectTimeout: 10_000,
      // The client's own timer cuts earlier.
      readTimeout: 60_000,
    };
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.length > 0) {
      if (headers["Content-Type"]?.includes("application/json")) {
        options.data = new TextDecoder().decode(body);
      } else {
        // Multipart: Android decodes the base64 and writes these exact bytes, with our Content-Type and its boundary.
        options.data = toBase64(body);
        options.dataType = "file";
      }
    }
    // The client gave up while the body was read: do not send.
    if (request.signal.aborted) throw new TypeError("aborted");

    const answer = await http.request(options);
    const answered = new Headers();
    for (const [name, value] of Object.entries(answer.headers)) {
      try {
        answered.append(name, String(value));
      } catch {
        // A name or value that `Headers` refuses.
      }
    }
    const empty = [204, 205, 304].includes(answer.status);
    // Android answers JSON already parsed.
    const text = typeof answer.data === "string" ? answer.data : JSON.stringify(answer.data);
    return new Response(empty ? null : text, { status: answer.status, headers: answered });
  };
}
