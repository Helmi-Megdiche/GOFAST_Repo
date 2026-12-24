import { notFound } from "next/navigation";

/**
 * Any address with no screen is a 404. Outside the shell on purpose: its guard renders nothing on the server, so the status would
 * stay 200. It also keeps Next's static not-found page, which has no nonce, out of the way (#438).
 */
export default function UnknownPage(): never {
  notFound();
}
