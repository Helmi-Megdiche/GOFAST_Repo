import { describe, expect, it } from "vitest";
import { main, parseArgs } from "./enrol-cli.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const run = async (argv: string[], env: Record<string, string | undefined>) => {
  const lines: string[] = [];
  const code = await main(argv, env, { log: (l) => lines.push(l), err: (l) => lines.push(l) });
  return { code, text: lines.join("\n") };
};

describe("GH-205: the staging driver:enrol command", () => {
  it("parses --driver, or --name with --phone, and refuses the rest", () => {
    expect(parseArgs(["--driver", ID, "--label", " Samsung "])).toEqual({
      driver: ID,
      label: "Samsung",
    });
    expect(parseArgs(["--name", "Sami Trabelsi", "--phone", "+21698000111"])).toEqual({
      name: "Sami Trabelsi",
      phone: "+21698000111",
      label: undefined,
    });
    // R305: the platform of the phone (absent: not judged), android or ios only
    expect(parseArgs(["--driver", ID, "--platform", "ios"])).toEqual({
      driver: ID,
      label: undefined,
      platform: "ios",
    });
    expect(
      parseArgs(["--name", "Sami Trabelsi", "--phone", "+21698000111", "--platform", "android"]),
    ).toMatchObject({
      platform: "android",
    });
    expect(() => parseArgs(["--driver", ID, "--platform", "windows"])).toThrow(/android or ios/);
    for (const bad of [
      [],
      ["--driver", "x"],
      ["--driver", ID, "--name", "A"],
      ["--name", "A"],
      ["--pin", "1234"],
      ["--driver"],
    ])
      expect(() => parseArgs(bad)).toThrow(/usage/);
  });

  it("refuses production, a missing or malformed DRIVER_PIN, no migrator URL and a short AUTH_SECRET, before connecting", async () => {
    const ok = {
      DRIVER_PIN: "4821",
      DATABASE_MIGRATOR_URL: "postgres://x@127.0.0.1:1/x",
      AUTH_SECRET: "s".repeat(40),
    };
    for (const env of [{ NODE_ENV: "production" }, { APP_ENV: "production" }])
      expect((await run(["--driver", ID], { ...ok, ...env })).text).toMatch(
        /refuses NODE_ENV or APP_ENV production/,
      );
    for (const pin of [undefined, "", "12", "12345", "12a4"])
      expect((await run(["--driver", ID], { ...ok, DRIVER_PIN: pin })).text).toMatch(/DRIVER_PIN/);
    expect((await run(["--driver", ID], { ...ok, DATABASE_MIGRATOR_URL: undefined })).text).toMatch(
      /DATABASE_MIGRATOR_URL/,
    );
    expect((await run(["--driver", ID], { ...ok, AUTH_SECRET: "short" })).text).toMatch(
      /AUTH_SECRET/,
    );
  });

  it("never prints the PIN", async () => {
    const r = await run(["--driver", ID], {
      DRIVER_PIN: "4821",
      DATABASE_MIGRATOR_URL: "postgres://x@127.0.0.1:1/x",
      AUTH_SECRET: "s".repeat(40),
    });
    expect(r.code).toBe(1);
    expect(r.text).not.toContain("4821");
  });
});
