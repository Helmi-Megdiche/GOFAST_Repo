import { randomBytes } from "node:crypto";

/**
 * A random secret in base64url, for a cookie, a link or a body. Never one with two hyphens in a row: `--` opens a comment in SQL, and the
 * web application firewall (CRS 942100) takes a token such as `8-Wjp--ofZ0...` for an injection. Its owner would then get 403 on every
 * request until the token ends, about one token in 29,000 (#697), and the firewall would write the token in its log.
 * Drawing again gives up about 1 % of the values: 256 random bits stay 256 for any use here.
 */
export function randomToken(bytes: number, draw: (size: number) => Buffer = randomBytes): string {
  for (;;) {
    const token = draw(bytes).toString("base64url");
    if (!token.includes("--")) return token;
  }
}
