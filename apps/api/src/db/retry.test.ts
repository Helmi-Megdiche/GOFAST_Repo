import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { DEADLOCK_RETRY, pgCode } from "./retry.ts";

// #139 change 2: the retry list lives in one place, and every listed call has replay `key` or `state` in the contract,
// so a second try gives what one try gives. A call with `none` or `event` on the list fails here.
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const spec = parse(
  readFileSync(
    createRequire(import.meta.url).resolve("@fastgo/contract/openapi.bundled.yaml"),
    "utf8",
  ),
) as Json;
const replayOf = (id: string): string | undefined => {
  for (const item of Object.values(spec.paths as Json))
    for (const op of Object.values(item as Json))
      if ((op as Json)?.operationId === id) return (op as Json)["x-replay"];
  return undefined;
};

describe("#139: DEADLOCK_RETRY", () => {
  it.each(DEADLOCK_RETRY.map((id) => [id]))("%s exists and has replay key or state", (id) => {
    expect(["key", "state"]).toContain(replayOf(id));
  });

  it("twin: the check refuses a call with replay none", () => {
    expect(replayOf("getOrder")).toBe("none");
    expect(["key", "state"]).not.toContain(replayOf("getOrder"));
  });

  it("pgCode finds the code on the error or down its cause, and ignores a code that is not a Postgres code", () => {
    expect(pgCode(Object.assign(new Error("x"), { code: "40P01" }))).toBe("40P01");
    expect(
      pgCode(
        new Error("Failed query", { cause: Object.assign(new Error("y"), { code: "55P03" }) }),
      ),
    ).toBe("55P03");
    expect(pgCode(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBeUndefined();
    expect(pgCode(null)).toBeUndefined();
  });
});
