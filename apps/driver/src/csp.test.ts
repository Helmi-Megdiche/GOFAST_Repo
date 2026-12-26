import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { driverCsp } from "../scripts/csp";

// #650: the policy of the driver web app is written once, in csp.caddy, which the driver image imports.
const root = path.resolve(import.meta.dirname, "..");
const read = (name: string) => readFileSync(path.join(root, name), "utf8");
const directive = (name: string) =>
  driverCsp()
    .split("; ")
    .find((part) => part.startsWith(`${name} `));

it("#650 every inline script of index.html is allowed by its hash, and no other inline script is", () => {
  const inline = [...read("index.html").matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, code]) => `'sha256-${createHash("sha256").update(code!).digest("base64")}'`,
  );
  expect(inline).toHaveLength(1);
  // 'wasm-unsafe-eval': the scanner's zxing wasm. It does not allow `eval`.
  expect(directive("script-src")).toBe(`script-src 'self' 'wasm-unsafe-eval' ${inline.join(" ")}`);
});

it("#650 connections stay on this host, no frame, plugin or outside form", () => {
  expect(directive("default-src")).toBe("default-src 'self'");
  expect(directive("connect-src")).toBe("connect-src 'self'");
  expect(directive("object-src")).toBe("object-src 'none'");
  expect(directive("frame-ancestors")).toBe("frame-ancestors 'none'");
  expect(directive("base-uri")).toBe("base-uri 'none'");
  expect(directive("form-action")).toBe("form-action 'self'");
});

it("#650 the driver image sends it, and the Android bundle has none of its own", () => {
  const caddy = read("../../infra/docker/driver.Caddyfile");
  expect(caddy).toMatch(/header \{[^}]*\n\t\timport csp\.caddy\n/);
  expect(read("../../infra/docker/driver.Dockerfile")).toContain(
    "COPY apps/driver/csp.caddy /etc/caddy/csp.caddy",
  );
  // Capacitor adds its own inline bridge to the page: a policy in the HTML would stop the app on Android.
  expect(read("index.html")).not.toMatch(/http-equiv/i);
});
