import { describe, expect, it } from "vitest";
import { buildCsp } from "./csp";

const directives = (csp: string) =>
  Object.fromEntries(
    csp.split("; ").map((part) => {
      const [name, ...values] = part.split(" ");
      return [name, values.join(" ")];
    }),
  );

describe("#438 buildCsp of the back office", () => {
  it("is this policy in a production build", () => {
    expect(directives(buildCsp({ nonce: "abc123", production: true }))).toEqual({
      "default-src": "'self'",
      "script-src": "'self' 'nonce-abc123' 'strict-dynamic'",
      "worker-src": "'self'",
      "style-src": "'self' 'unsafe-inline'",
      "img-src": "'self' data: blob:",
      "font-src": "'self'",
      "connect-src": "'self'",
      "object-src": "'none'",
      "base-uri": "'self'",
      "form-action": "'self'",
      "frame-ancestors": "'none'",
    });
  });

  it("adds 'unsafe-eval' in next dev only", () => {
    expect(directives(buildCsp({ nonce: "n", production: false }))["script-src"]).toBe(
      "'self' 'nonce-n' 'strict-dynamic' 'unsafe-eval'",
    );
  });
});
