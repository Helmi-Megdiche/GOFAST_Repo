import { ATTACHMENT_TYPES } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import { SAMPLES } from "./samples.ts";
import { SNIFFED_TYPES, sniffType } from "./sniff.ts";

describe("GH-27 FE-06: the type of a file is read from its first bytes", () => {
  it("knows exactly the domain's types (ATTACHMENT_TYPES), no more, no fewer", () => {
    expect([...SNIFFED_TYPES].sort()).toEqual([...ATTACHMENT_TYPES].sort());
  });

  it.each(ATTACHMENT_TYPES.map((t) => [t]))("recognises %s", (type) => {
    expect(sniffType(SAMPLES[type])).toBe(type);
  });

  it.each([
    ["an empty file", Buffer.alloc(0)],
    ["plain text named .jpg", Buffer.from("hello, this is not a picture")],
    ["a GIF", Buffer.from("GIF89a\x01\x00\x01\x00", "latin1")],
    ["an HTML page", Buffer.from("<!doctype html><script>alert(1)</script>")],
    ["a ZIP (docx)", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0])],
    [
      "a RIFF that is not WebP (WAV)",
      Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt ")]),
    ],
    ["a JPEG cut after two bytes", Buffer.from([0xff, 0xd8])],
    ["a PNG signature one byte short", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a])],
    ["%PDF without the dash", Buffer.from("%PDF1.7")],
  ])("refuses %s", (_name, bytes) => {
    expect(sniffType(bytes)).toBeNull();
  });
});
