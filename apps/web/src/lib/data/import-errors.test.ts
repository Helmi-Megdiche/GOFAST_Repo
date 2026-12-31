import { describe, expect, it } from "vitest";
import { lineErrorKeys } from "./import-errors";

describe("lineErrorKeys", () => {
  it.each([
    ["order", "contractRequired", "order", "contractLimit"],
    ["cod_tnd", "contractRequired", "cod_tnd", "contractRequired"],
    ["order", "tooManyUnconfirmed", "order", "tooManyUnconfirmed"],
    ["phone", "tooManyToRecipient", "phone", "tooManyToRecipient"],
    ["other", "newReason", "unknown", "unknown"],
  ])("SEC3 R104 MER5: %s %s reads %s %s", (name, reason, column, key) => {
    expect(lineErrorKeys({ name, reason })).toEqual({ column, reason: key });
  });
});
