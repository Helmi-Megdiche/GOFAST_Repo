/**
 * The Content-Security-Policy of the web pages (GH-162), enforced. It stops outside scripts,
 * connections, frames, plugins, `eval`, forms posting elsewhere and being framed. 'unsafe-inline' in
 * script-src (provisional) leaves an inline script injected into a page able to run. See next.config.ts
 * for why each source is there, and why there is no nonce as in the back office. `googleClientId` non-empty adds the four Google Identity Services sources
 * (ESP-09, #222), the list of developers.google.com/identity/gsi/web/guides/get-google-api-clientid:
 * script `accounts.google.com/gsi/client`, frame `accounts.google.com/gsi/` (the button), connect
 * `accounts.google.com/gsi/` and style `accounts.google.com/gsi/style`. Nothing else is widened,
 * and with no client id the policy is the one it was before.
 */
export function buildCsp(options: { production: boolean; googleClientId?: string }): string {
  const google = Boolean(options.googleClientId?.trim());
  const gsi = "https://accounts.google.com/gsi/";
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${options.production ? "" : " 'unsafe-eval'"}${google ? ` ${gsi}client` : ""}`,
    `style-src 'self' 'unsafe-inline'${google ? ` ${gsi}style` : ""}`,
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self'${google ? ` ${gsi}` : ""}`,
    ...(google ? [`frame-src ${gsi}`] : []),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
