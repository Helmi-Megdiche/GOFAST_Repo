import { describe, expect, it } from "vitest";
import { fileSizeOf } from "./file-size";

describe("ESP-06: the size of a file as a claim shows it", () => {
  it("counts KB with no decimal and never says 0", () => {
    expect(fileSizeOf(1, "fr")).toEqual({ unit: "kb", value: "1" });
    expect(fileSizeOf(340 * 1024, "fr")).toEqual({ unit: "kb", value: "340" });
    expect(fileSizeOf(340 * 1024 + 700, "en")).toEqual({ unit: "kb", value: "341" });
  });

  it("counts MB with one decimal, written as the locale writes it (Latin digits in Arabic)", () => {
    const bytes = Math.round(1.2 * 1024 * 1024);
    expect(fileSizeOf(bytes, "fr")).toEqual({ unit: "mb", value: "1,2" });
    expect(fileSizeOf(bytes, "en")).toEqual({ unit: "mb", value: "1.2" });
    expect(fileSizeOf(bytes, "ar")).toEqual({ unit: "mb", value: "1.2" });
  });

  it("never writes 1024 KB", () => {
    expect(fileSizeOf(1024 * 1024 - 1, "en")).toEqual({ unit: "mb", value: "1.0" });
  });
});
