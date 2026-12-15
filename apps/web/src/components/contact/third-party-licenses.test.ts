import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** FE-06 (GH-33) S1: the ALTCHA widget is MIT and the notice must ship with it. */
describe("third-party licence notice", () => {
  it("public/third-party-licenses.txt carries the full ALTCHA MIT text", () => {
    const notice = readFileSync("public/third-party-licenses.txt", "utf8");
    const licence = readFileSync("node_modules/altcha/LICENSE.txt", "utf8").trim();
    expect(notice).toContain("Copyright (c) 2023 Daniel Regeci");
    expect(notice).toContain(licence);
  });
});
