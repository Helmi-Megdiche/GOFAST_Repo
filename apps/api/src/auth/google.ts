import { createRemoteJWKSet, errors, type JWTVerifyGetKey, jwtVerify } from "jose";
import { storedText } from "../text/stored.ts";

/** What the API keeps of a Google ID token (R103): the identity and its verified e-mail. */
export type GoogleIdentity = {
  sub: string;
  email: string;
  name: string | null;
  /** When the token stops being valid (ms): its one-use mark is kept until then (SEC4). */
  expiresAt: number;
};

/** The token is not a valid Google ID token for this app: 401 `credential` `invalidCredentials`. */
export class GoogleTokenInvalid extends Error {}
/** Google's keys could not be read: 503 PROVIDER_UNAVAILABLE (the caller may try again). */
export class GoogleUnavailable extends Error {}

/** GH-212: the check of a Google ID token, behind one interface so tests sign their own tokens. */
export abstract class GoogleVerifier {
  abstract verify(credential: string): Promise<GoogleIdentity>;
}

const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
/** Plan OK note (#212): a token issued in the future beyond this clock skew is refused. Team decision, like Google's own libraries. */
const MAX_SKEW_S = 300;
const GOOGLE_KEYS = new URL("https://www.googleapis.com/oauth2/v3/certs");

/** Raised by the key getter when Google's key set cannot be read (network, an answer that is not 200, not a key set). */
class KeysDown extends Error {}

/**
 * The real check (Helmi, 13 Dec): the signature against Google's published keys (fetched and cached by `jose`), `iss`, `aud` = our
 * client IDs, expiry, and `email_verified` true. Anything wrong with the token is GoogleTokenInvalid; a failure to read the keys is
 * GoogleUnavailable (review S1: every failure of the key getter except "no key matches the token" is the keys', not the token's).
 * `keys` is for tests: a local key set, or the URL of a local key server, in place of Google's.
 */
export class JoseGoogleVerifier extends GoogleVerifier {
  private readonly keys: JWTVerifyGetKey;
  constructor(
    private readonly clientIds: string[],
    keys?: JWTVerifyGetKey | URL,
    private readonly now: () => Date = () => new Date(),
  ) {
    super();
    if (clientIds.length === 0) throw new Error("JoseGoogleVerifier needs at least one client ID");
    const get =
      keys === undefined || keys instanceof URL
        ? // jose caches the key set (one fetch, then again only for an unknown key id or after its cache age)
          createRemoteJWKSet(keys ?? GOOGLE_KEYS, { timeoutDuration: 5000 })
        : keys;
    this.keys = async (header, token) => {
      try {
        return await get(header, token);
      } catch (error) {
        if (
          error instanceof errors.JWKSNoMatchingKey ||
          error instanceof errors.JWKSMultipleMatchingKeys
        )
          throw error;
        throw new KeysDown();
      }
    };
  }

  override async verify(credential: string): Promise<GoogleIdentity> {
    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(credential, this.keys, {
        issuer: ISSUERS,
        audience: this.clientIds,
        algorithms: ["RS256"],
        currentDate: this.now(),
        requiredClaims: ["sub", "exp", "iat"],
      }));
    } catch (error) {
      if (error instanceof KeysDown) throw new GoogleUnavailable();
      throw new GoogleTokenInvalid();
    }
    const iat = payload["iat"];
    if (typeof iat !== "number" || iat > this.now().getTime() / 1000 + MAX_SKEW_S)
      throw new GoogleTokenInvalid();
    const sub = payload["sub"];
    const email = payload["email"];
    if (typeof sub !== "string" || sub === "" || sub.length > 255) throw new GoogleTokenInvalid();
    if (typeof email !== "string" || email === "" || email.length > 254 || !email.includes("@"))
      throw new GoogleTokenInvalid();
    if (payload["email_verified"] !== true) throw new GoogleTokenInvalid();
    // SEC8: a name typed at Google, stored as one typed here. The e-mail is an identity: kept as Google signed it.
    const name =
      typeof payload["name"] === "string" ? storedText(payload["name"], 200) || null : null;
    // a number: `jwtVerify` requires `exp` and checked it
    return { sub, email, name, expiresAt: Number(payload["exp"]) * 1000 };
  }
}
