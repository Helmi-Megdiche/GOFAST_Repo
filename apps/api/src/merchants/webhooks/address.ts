import { BlockList, isIP } from "node:net";

/** Names that never lead to a shop on the internet. */
const PRIVATE_NAMES = /\.(localhost|local|internal|lan|arpa|test|invalid|onion)$/;

/**
 * PRO-07: may this be the address of a webhook? The worker POSTs to it (SSRF): https, a domain name, no port, user info or fragment.
 * Checked when it is stored and again before each send; `isPublicAddress` then checks what the name leads to.
 */
export function isWebhookUrl(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (value.length > 500 || /[\u0000-\u0020\u007f-\u009f\s#]/.test(value)) return false;
  // the host as written, see isPushEndpoint: `:443`, `user@`, a backslash or a percent sign make it differ from what `URL` reads
  const written = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?=$|[/?])/i.exec(value)?.[1];
  if (!written) return false;
  const host = written.toLowerCase();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hostname !== host || url.port || url.username || url.password) return false;
  // a last label that starts with a letter: no IP address in any notation
  return /\.[a-z][a-z0-9-]*$/.test(host) && !isIP(host) && !PRIVATE_NAMES.test(host);
}

const blocked4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked4.addSubnet(net, bits, "ipv4");

/** IPv6 the other way round: only global unicast, so mapped, translated, local and multicast forms are refused. */
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const blocked6 = new BlockList();
for (const [net, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  blocked6.addSubnet(net, bits, "ipv6");

export function isPublicAddress(ip: string): boolean {
  switch (isIP(ip)) {
    case 4:
      return !blocked4.check(ip, "ipv4");
    case 6:
      // a zone id names a local interface
      return !ip.includes("%") && global6.check(ip, "ipv6") && !blocked6.check(ip, "ipv6");
    default:
      return false;
  }
}
