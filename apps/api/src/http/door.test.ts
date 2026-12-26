import { describe, expect, it } from "vitest";
import { doorOf, staffMayEnter, staffRefused } from "./door.ts";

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
