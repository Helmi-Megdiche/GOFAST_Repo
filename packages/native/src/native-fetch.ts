import { CapacitorHttp, type HttpOptions, type HttpResponse } from "@capacitor/core";
import { STAGING_PASS_HEADER } from "./staging-pass";

/**
 * The `fetch` of the API client in a native app (LIV-01, APP-01): the API has no CORS, so requests go through Capacitor's native HTTP,
 * called explicitly (the global fetch patch stays off). The bearer token goes only to the configured origin, never to a public route.
 * A rejection of the plugin is a lost answer (the client turns it into `NetworkError`). Nothing here logs.
 */
export type NativeFetchOptions = {
  /** `nativeApiOrigin`. Null: every request is rejected and nothing is sent. */
  origin: string | null;
  token: () => string | null;
  /** True for a route that must not get the token (`method`, path). */
  isPublicRoute?: (method: string, path: string) => boolean;
  http?: Pick<typeof CapacitorHttp, "request">;
  /** APP-01, DEV builds on staging: sent on every request to the origin, public routes too. Empty or absent: no header. */
  stagingPass?: string | null;
};

/** `idempotency-key` to `Idempotency-Key`: Java reads `Content-Type` by that name. */
const headerName = (name: string) => name.replace(/(^|-)[a-z]/g, (part) => part.toUpperCase());

/** The `Accept` of a caller that wants bytes: Android answers text otherwise, which spoils a PDF or a picture. */
const BINARY_ACCEPT = "application/octet-stream";

/** In chunks: a photo is several MB, too many arguments for one `fromCharCode`. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function createNativeFetch({
  origin,
  token,
  isPublicRoute = () => false,
  http = CapacitorHttp,
  stagingPass,
}: NativeFetchOptions) {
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
    if (stagingPass) headers[STAGING_PASS_HEADER] = stagingPass;

    const options: HttpOptions = {
      url: request.url,
      method: request.method,
      headers,
      disableRedirects: true,
      connectTimeout: 10_000,
      // Silence after the request was written. Never cuts before the timer of a caller in the Android apps (the longest is 90 s); a request
      // the caller gave up on ends by itself, on the server or at this limit.
      readTimeout: 90_000,
    };
    const binary = request.headers.get("accept") === BINARY_ACCEPT;
    if (binary) options.responseType = "arraybuffer";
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

    // #572: the plugin cannot cancel one request, so the caller is let go at once and the late answer or error is ignored.
    let giveUp = () => {};
    const gaveUp = new Promise<never>((_, reject) => {
      giveUp = () => reject(new TypeError("aborted"));
    });
    request.signal.addEventListener("abort", giveUp);
    let answer: HttpResponse;
    try {
      answer = await Promise.race([http.request(options), gaveUp]);
    } finally {
      request.signal.removeEventListener("abort", giveUp);
    }
    const answered = new Headers();
    for (const [name, value] of Object.entries(answer.headers)) {
      try {
        answered.append(name, String(value));
      } catch {
        // A name or value that `Headers` refuses.
      }
    }
    const empty = [204, 205, 304].includes(answer.status);
    // Android sends base64 only for a success that is not JSON: an error stream and JSON come as text or parsed.
    const base64 =
      binary &&
      answer.status < 400 &&
      typeof answer.data === "string" &&
      !answered.get("content-type")?.includes("application/json");
    // Android answers JSON already parsed.
    const text = typeof answer.data === "string" ? answer.data : JSON.stringify(answer.data);
    const content = base64 ? fromBase64(answer.data as string) : text;
    return new Response(empty ? null : content, { status: answer.status, headers: answered });
  };
}
