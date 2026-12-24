/**
 * FE-13: the push services the browsers subscribe to. The worker POSTs to the stored address, so anything else is refused (SSRF): https, no
 * port, no user info, one of these hosts. Checked when it is stored and again before each send.
 */
const HOSTS = ["fcm.googleapis.com", "updates.push.services.mozilla.com"];
const SUFFIXES = [".push.apple.com", ".notify.windows.com"];

export function isPushEndpoint(endpoint: string): boolean {
  // the host as written: `:443`, `user@`, a backslash or a percent sign make it differ from what `URL` reads
  const written = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?=$|[/?#])/i.exec(endpoint)?.[1];
  if (!written) return false;
  const host = written.toLowerCase();
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.hostname !== host || url.port || url.username || url.password) return false;
  return HOSTS.includes(host) || SUFFIXES.some((s) => host.endsWith(s));
}
