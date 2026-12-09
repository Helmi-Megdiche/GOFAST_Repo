import { describe, expect, it } from "vitest";
import { z } from "./zod";

describe("zod without JIT (GH-162)", () => {
  it("is configured before any schema parses, so no new Function probe reaches the CSP", () => {
    expect(z.config().jitless).toBe(true);
  });
  it("still validates", () => {
    expect(z.object({ a: z.string() }).safeParse({ a: 1 }).success).toBe(false);
    expect(z.object({ a: z.string() }).safeParse({ a: "x" }).success).toBe(true);
  });
});
