/**
 * The Content-Security-Policy of the web pages (GH-162), enforced. It stops outside scripts,
 * connections, frames, plugins, `eval`, forms posting elsewhere and being framed. 'unsafe-inline' in
 * script-src (provisional) leaves an inline script injected into a page able to run. See next.config.ts
 * for why each source is there, and why there is no nonce as in the back office. `googleClientId` non-empty adds the four Google Identity Services sources
 * (ESP-09, #222), the list of developers.google.com/identity/gsi/web/guides/get-google-api-clientid:
 * script `accounts.google.com/gsi/client`, frame `accounts.google.com/gsi/` (the button), connect
 * `accounts.google.com/gsi/` and style `accounts.google.com/gsi/style`. Nothing else is widened,
 * and with no client id the policy is the one it was before.
 * `shopify` (PRO-08) is for the one page the Shopify admin shows in a frame: App Bridge's script and
 * calls from cdn.shopify.com, and framed by that shop's admin only (`shop` already checked by
 * `shopifyShop`); without a shop nobody frames it.
 */
export function buildCsp(options: {
  production: boolean;
  googleClientId?: string;
  shopify?: { shop: string | null };
}): string {
  const google = Boolean(options.googleClientId?.trim());
  const gsi = "https://accounts.google.com/gsi/";
  const cdn = options.shopify ? " https://cdn.shopify.com" : "";
  const shop = options.shopify?.shop;
  const ancestors = shop ? `https://${shop} https://admin.shopify.com` : "'none'";
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${options.production ? "" : " 'unsafe-eval'"}${google ? ` ${gsi}client` : ""}${cdn}`,
    `style-src 'self' 'unsafe-inline'${google ? ` ${gsi}style` : ""}`,
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self'${google ? ` ${gsi}` : ""}${cdn}`,
    ...(google ? [`frame-src ${gsi}`] : []),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${ancestors}`,
  ].join("; ");
}

/**
 * SEC5: the policy of the files that run as a worker, which take the policy of their own answer and not the page's: the street map's and
 * the captcha's (/_next/static). Caddy gives an answer without a policy one that loads nothing: the
 * worker could not fetch its own code.
 */
export const WORKER_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** SEC5: the same for the push worker /sw.js, whose notification shows an icon. */
export const PUSH_WORKER_CSP = `${WORKER_CSP}; img-src 'self'`;
