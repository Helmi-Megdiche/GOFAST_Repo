import { describe, expect, it } from "vitest";
import { customerRefused, doorOf, ownOrigin, staffMayEnter, staffRefused } from "./door.ts";

const through = (value: string | string[] | undefined) => ({ "x-gofast-door": value });

describe("T60 the door a request came through", () => {
  it.each(["public", "vpn", "tunnel"])("T60 reads %s", (door) => {
    expect(doorOf(through(door))).toBe(door);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["unknown", "lan"],
    ["another case", "VPN"],
    ["repeated, as Node joins it", "public, vpn"],
    ["repeated, as a list", ["vpn", "vpn"]],
  ])("T60 knows no door when the header is %s", (_name, value) => {
    expect(doorOf(through(value))).toBeNull();
  });

  it("T60 with `backoffice` staff enter by the VPN and the tunnel only, and nothing else is trusted", () => {
    expect(staffMayEnter("backoffice", through("vpn"))).toBe(true);
    expect(staffMayEnter("backoffice", through("tunnel"))).toBe(true);
    expect(staffMayEnter("backoffice", through("public"))).toBe(false);
    expect(staffMayEnter("backoffice", through("lan"))).toBe(false);
    expect(staffMayEnter("backoffice", {})).toBe(false);
  });

  it("T60 with `any` (laptop, tests) every door does", () => {
    expect(staffMayEnter("any", {})).toBe(true);
    expect(staffMayEnter("any", through("public"))).toBe(true);
  });

  it("T60 refuses the back-office roles only: a driver has a staff account but uses the public driver host", () => {
    for (const role of ["agent", "admin", "cashier", "hr"] as const)
      expect(staffRefused("backoffice", role, {})).toBe(true);
    for (const role of ["driver", "individual", "merchant"] as const)
      expect(staffRefused("backoffice", role, {})).toBe(false);
    expect(staffRefused("any", "admin", {})).toBe(false);
    expect(staffRefused("backoffice", "admin", through("vpn"))).toBe(false);
  });
});

describe("SEC5 the origin of the door a request came through", () => {
  const SITE = "https://gofast.example";
  const DRIVER = "https://driver.gofast.example";
  const VPN = "https://bo.gofast.example:18444";
  const TUNNEL = "https://localhost:18444";
  const ALLOWED = [SITE, DRIVER, VPN, TUNNEL];
  const DOORS = [
    ["the website", "public", SITE],
    ["the driver app", "public", DRIVER],
    ["the back office on the VPN", "vpn", VPN],
    ["the back office by the tunnel", "tunnel", TUNNEL],
  ] as const;
  const from = (door: string | undefined, host: string | undefined, origin?: string) =>
    ownOrigin(ALLOWED, { origin, host, "x-gofast-door": door });

  it.each(DOORS)("SEC5 %s takes its own origin and none of the others", (_name, door, own) => {
    const host = own.slice("https://".length);
    for (const [, , origin] of DOORS)
      expect([origin, from(door, host, origin)]).toEqual([origin, origin === own]);
  });

  it("SEC5 no origin, an origin that is not in the list, or no host: refused", () => {
    expect(from("public", "gofast.example")).toBe(false);
    expect(from("public", "gofast.example", "null")).toBe(false);
    expect(from("public", "other.example", "https://other.example")).toBe(false);
    expect(from("public", undefined, SITE)).toBe(false);
    expect(from("public", "not a host", SITE)).toBe(false);
  });

  it("SEC5 a host with the default port written out, or in capitals, is the same host", () => {
    expect(from("public", "gofast.example:443", SITE)).toBe(true);
    expect(from("public", "GOFAST.example", SITE)).toBe(true);
  });

  it("SEC9 the letter case of the scheme and the host of an origin does not matter, its door does", () => {
    expect(from("public", "gofast.example", "HTTPS://GoFast.Example")).toBe(true);
    expect(from(undefined, undefined, "HTTPS://GoFast.Example")).toBe(true);
    expect(from("public", "gofast.example", DRIVER.toUpperCase())).toBe(false);
  });

  it("SEC5 a door that is not known does not widen the rule", () => {
    expect(from("lan", "gofast.example", SITE)).toBe(true);
    expect(from("lan", "gofast.example", DRIVER)).toBe(false);
  });

  it("SEC5 without Caddy in front (development) the list alone decides", () => {
    expect(from(undefined, "127.0.0.1:4000", SITE)).toBe(true);
    expect(from(undefined, "127.0.0.1:4000", "https://other.example")).toBe(false);
  });

  it("SEC5 a customer, merchant or driver session is not one of the back office's doors", () => {
    for (const role of ["individual", "merchant", "driver"] as const) {
      expect(customerRefused(role, through("vpn"))).toBe(true);
      expect(customerRefused(role, through("tunnel"))).toBe(true);
      expect(customerRefused(role, through("public"))).toBe(false);
      expect(customerRefused(role, {})).toBe(false);
    }
    for (const door of ["vpn", "tunnel"])
      expect(customerRefused("admin", through(door))).toBe(false);
  });
});
