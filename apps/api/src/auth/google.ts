import { createRemoteJWKSet, errors, type JWTVerifyGetKey, jwtVerify } from "jose";

/** What the API keeps of a Google ID token (R103): the identity and its verified e-mail. */
export type GoogleIdentity = { sub: string; email: string; name: string | null };

/** The token is not a valid Google ID token for this app: 401 `credential` `invalidCredentials`. */
export class GoogleTokenInvalid extends Error {}
/** Google's keys could not be read: 503 PROVIDER_UNAVAILABLE (the caller may try again). */
export class GoogleUnavailable extends Error {}

/** GH-212: the check of a Google ID token, behind one interface so tests sign their own tokens. */
export abstract class GoogleVerifier {
  abstract verify(credential: string): Promise<GoogleIdentity>;
}

const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const GOOGLE_KEYS = new URL("https://www.googleapis.com/oauth2/v3/certs");

/**
 * The real check (Helmi, 13 Dec): the signature against Google's published keys (fetched and cached by `jose`), `iss`, `aud` = our
 * client ID, expiry, and `email_verified` true. Anything wrong is GoogleTokenInvalid; only a failure to read the keys is
 * GoogleUnavailable. `keys` is for tests: a local key set in place of Google's.
 */
export class JoseGoogleVerifier extends GoogleVerifier {
  private readonly keys: JWTVerifyGetKey;
  constructor(
    private readonly clientIds: string[],
    keys?: JWTVerifyGetKey,
    private readonly now: () => Date = () => new Date(),
  ) {
    super();
    if (clientIds.length === 0) throw new Error("JoseGoogleVerifier needs at least one client ID");
    this.keys = keys ?? createRemoteJWKSet(GOOGLE_KEYS);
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
      if (error instanceof errors.JWKSTimeout || isFetchFailure(error))
        throw new GoogleUnavailable();
      throw new GoogleTokenInvalid();
    }
    const sub = payload["sub"];
    const email = payload["email"];
    if (typeof sub !== "string" || sub === "" || sub.length > 255) throw new GoogleTokenInvalid();
    if (typeof email !== "string" || email === "" || email.length > 254 || !email.includes("@"))
      throw new GoogleTokenInvalid();
    if (payload["email_verified"] !== true) throw new GoogleTokenInvalid();
    const name = typeof payload["name"] === "string" ? payload["name"].slice(0, 200) : null;
    return { sub, email, name };
  }
}

/** The key set could not be fetched (network, DNS, an answer that is not a key set): not the token's fault. */
function isFetchFailure(error: unknown): boolean {
  if (error instanceof errors.JOSEError) return error.code === "ERR_JWKS_INVALID";
  return error instanceof TypeError || (error as { name?: string })?.name === "AbortError";
}
