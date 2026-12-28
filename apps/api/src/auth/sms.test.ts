import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { type SmsKind, AllowedSmsSender, codeText, SmsSender } from "./sms.ts";

describe("BO-04 R102: the SMS of a code", () => {
  it.each(["fr", "ar", "en"])(
    "BO-04 R102: in %s, the phone order's code says to give it to the agent; every other purpose keeps its text",
    (locale) => {
      const order = codeText(locale, "123456", 10, "customerPhone");
      const plain = codeText(locale, "123456", 10, "signUp");
      expect(order).toContain("123456");
      expect(order).toContain("10");
      expect(order).toContain("Apex Delivery");
      expect(order).not.toBe(plain);
      expect(codeText(locale, "123456", 10)).toBe(plain);
      expect(order).not.toMatch(/[{}]/);
    },
  );
});

describe("R904: the list of allowed phones", () => {
  class Capture extends SmsSender {
    readonly sent: string[][] = [];
    override async send(phone: string, text: string, ref: string, kind: SmsKind): Promise<void> {
      this.sent.push([phone, text, ref, kind]);
    }
  }

  it("R904: a listed phone goes to the provider, any other to the other sender", async () => {
    const inner = new Capture();
    const other = new Capture();
    const s = new AllowedSmsSender(inner, new Set(["+21620000000"]), other);
    await s.send("+21620000000", "a", "row-1", "code");
    await s.send("+21620000001", "b", "row-2", "notice");
    expect(inner.sent).toEqual([["+21620000000", "a", "row-1", "code"]]);
    expect(other.sent).toEqual([["+21620000001", "b", "row-2", "notice"]]);
  });

  it("R102: by default an unlisted phone gets nothing: the log holds the masked phone, never the code", async () => {
    const lines: string[] = [];
    vi.spyOn(Logger.prototype, "log").mockImplementation((line) => void lines.push(String(line)));
    const inner = new Capture();
    await new AllowedSmsSender(inner, new Set()).send(
      "+21620000001",
      "Code : 123456",
      "row-1",
      "code",
    );
    expect(inner.sent).toEqual([]);
    expect(lines).toEqual(["sms to +216 20 ••• 001"]);
    vi.restoreAllMocks();
  });

  it("R904 #733: the room is the provider's; a sender without a ceiling always has some", async () => {
    let room = false;
    class Full extends Capture {
      override async room(): Promise<boolean> {
        return room;
      }
    }
    const s = new AllowedSmsSender(new Full(), new Set());
    expect(await s.room("notice")).toBe(false);
    room = true;
    expect(await s.room("notice")).toBe(true);
    expect(await new AllowedSmsSender(new Capture(), new Set()).room("notice")).toBe(true);
  });
});
