/**
 * The Content-Security-Policy of the back office (#438), ENFORCED: proxy.ts builds it with a new nonce for each page.
 * - script-src: no 'unsafe-inline'. Next puts the nonce on its own scripts, the locale layout on the theme script, and
 *   'strict-dynamic' lets those load the chunks. 'unsafe-eval' in `next dev` only (React).
 * - style-src 'unsafe-inline': React `style={}` attributes. A nonce cannot cover an attribute.
 * - img-src blob: and data: for the file previews.
 * - connect-src 'self': /v1 is rewritten to the API server-side, and the live WebSocket is on this host.
 * - worker-src 'self': the street map's worker (MapLibre, phone order) is our own file, and 'strict-dynamic' in script-src allows none.
 * No frame or media source: no screen uses one.
 */
export function buildCsp({ nonce, production }: { nonce: string; production: boolean }): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${production ? "" : " 'unsafe-eval'"}`,
    "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
