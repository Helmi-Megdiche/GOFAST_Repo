import { describe, expect, it } from "vitest";
import { formatDate, formatDayRange, formatDateParts, formatMonth } from "./date";

describe("formatDate", () => {
  // Tunisia is UTC+1 all year (no daylight saving time).
  it("shows time in Africa/Tunis, not UTC", () => {
    const utc = "2026-11-04T23:30:00Z";
    expect(formatDate(utc, "fr", "time")).toBe("00\u00a0h\u00a030");
    expect(formatDate(utc, "en", "time")).toBe("00:30");
    expect(formatDate(utc, "ar", "time")).toBe("00:30");
  });

  it("writes the French time as 14 h 20 and keeps 14:20 in en and ar", () => {
    const utc = "2026-11-04T13:20:00Z"; // 14:20 in Tunis
    expect(formatDate(utc, "fr", "time")).toBe("14\u00a0h\u00a020");
    expect(formatDate(utc, "fr", "dateTime").endsWith("14\u00a0h\u00a020")).toBe(true);
    expect(formatDate(utc, "en", "time")).toBe("14:20");
    expect(formatDate(utc, "ar", "time")).toBe("14:20");
    expect(formatDate(utc, "fr", "date")).not.toContain("\u00a0h\u00a0");
  });

  it("rolls the date over with the time zone", () => {
    const utc = "2026-11-04T23:30:00Z"; // 5 November, 00:30 in Tunis
    expect(formatDate(utc, "fr")).toContain("5");
    expect(formatDate(utc, "fr")).toContain("2026");
    expect(formatDate(utc, "en")).toContain("5");
  });

  it("uses Latin digits in Arabic", () => {
    expect(formatDate("2026-11-04T10:00:00Z", "ar", "dateTime")).toMatch(/2026/);
    expect(formatDate("2026-11-04T10:00:00Z", "ar", "dateTime")).not.toMatch(/[٠-٩]/);
  });

  it("shows a month and year, in the Tunis time zone", () => {
    // 23:30 UTC on 31 October is 00:30 on 1 November in Tunis.
    expect(formatDate("2026-10-31T23:30:00Z", "fr", "month")).toBe("novembre 2026");
    expect(formatDate("2026-10-15T10:00:00Z", "en", "month")).toBe("October 2026");
    expect(formatDate("2026-10-15T10:00:00Z", "ar", "month")).toMatch(/2026/);
  });

  it("GES-03: gives a short month and year for a badge", () => {
    expect(formatDate("2027-01-10T12:00:00Z", "fr", "mediumMonth")).toBe("janv. 2027");
    expect(formatDate("2027-05-14T12:00:00Z", "en", "mediumMonth")).toBe("May 2027");
    expect(formatDate("2027-05-14T12:00:00Z", "ar", "mediumMonth")).toContain("2027");
  });

  it("shortens the month for tables, keeping the year and the Tunis day", () => {
    // 23:30 UTC on 30 November is 1 December in Tunis.
    expect(formatDate("2026-11-30T23:30:00Z", "fr", "mediumDate")).toBe("1er déc. 2026");
    expect(formatDate("2026-10-28T10:00:00Z", "en", "mediumDate")).toBe("28 Oct 2026");
    expect(formatDate("2026-10-28T10:00:00Z", "en", "shortDate")).toBe("28 Oct");
    expect(formatDate("2026-11-30T23:30:00Z", "fr", "shortDate")).toBe("1er déc.");
    expect(formatDate("2026-10-28T10:00:00Z", "ar", "mediumDate")).toContain("2026");
  });

  it.each(["fr", "ar", "en"] as const)("%s: a date in figures, with its year", (locale) => {
    // 23:30 UTC on 31 August is 1 September in Tunis. No "1er" in figures, no direction mark in Arabic.
    expect(formatDate("2026-08-31T23:30:00Z", locale, "numericDate")).toBe("01/09/2026");
    expect(formatDateParts("2026-09-30T10:00:00Z", locale, "numericDate")).toEqual([
      { text: "30/09/2026", ltr: true },
    ]);
  });

  it("writes the first of the month 1er in French only (A25), and no other day or hour", () => {
    const first = "2027-01-01T00:01:00Z";
    expect(formatDate(first, "fr")).toBe("1er janvier 2027");
    expect(formatDate(first, "fr", "weekdayDate")).toBe("vendredi 1er janvier");
    expect(formatDate(first, "fr", "dateTime")).toMatch(/^1er janvier 2027 à 01\u00a0h\u00a001$/);
    expect(formatDate(first, "en")).toBe("1 January 2027");
    expect(formatDate(first, "ar")).toMatch(/^1 /);
    expect(formatDate("2027-01-11T10:00:00Z", "fr")).toBe("11 janvier 2027");
    expect(formatDate("2027-01-21T10:00:00Z", "fr")).toBe("21 janvier 2027");
  });

  it("accepts Date and epoch milliseconds", () => {
    const ms = Date.UTC(2026, 10, 4, 10, 0, 0);
    expect(formatDate(new Date(ms), "fr", "time")).toBe("11\u00a0h\u00a000");
    expect(formatDate(ms, "fr", "time")).toBe("11\u00a0h\u00a000");
  });

  it("rejects invalid dates", () => {
    expect(() => formatDate("not a date", "fr")).toThrow(RangeError);
  });
});

describe("formatDateParts (S3)", () => {
  const utc = "2026-11-04T10:00:00Z";

  it("keeps only the time LTR in Arabic, so the date reads in Arabic order", () => {
    const parts = formatDateParts(utc, "ar", "dateTime");
    expect(parts.map((p) => p.text).join("")).toBe(formatDate(utc, "ar", "dateTime"));
    expect(parts.filter((p) => p.ltr).map((p) => p.text)).toEqual(["11:00"]);
    // The words and the day are outside the LTR piece.
    const rtl = parts
      .filter((p) => !p.ltr)
      .map((p) => p.text)
      .join("");
    expect(rtl).toMatch(/[\u0600-\u06ff]/);
    expect(rtl).toMatch(/4/);
  });

  it("a date without a time has no LTR piece in Arabic", () => {
    expect(formatDateParts(utc, "ar", "date").every((p) => !p.ltr)).toBe(true);
  });

  it("a time alone is one LTR piece in Arabic", () => {
    expect(formatDateParts(utc, "ar", "time")).toEqual([{ text: "11:00", ltr: true }]);
  });

  it.each(["fr", "en"] as const)("%s stays one piece, as formatDate gives it", (locale) => {
    expect(formatDateParts(utc, locale, "dateTime")).toEqual([
      { text: formatDate(utc, locale, "dateTime"), ltr: true },
    ]);
  });
});

describe("formatDayRange", () => {
  const range = (from: string, to: string, locale: "fr" | "ar" | "en") =>
    formatDayRange(`${from}T11:00:00Z`, `${to}T11:00:00Z`, locale);
  it("names a month and a year once when both days share them", () => {
    expect(range("2026-12-14", "2026-12-20", "fr")).toBe("14–20 déc. 2026");
    expect(range("2026-12-14", "2026-12-20", "en")).toBe("14–20 Dec 2026");
    expect(range("2026-12-14", "2026-12-20", "ar")).toMatch(/^14–20 ديسمبر/);
  });
  it("names both months, and both years", () => {
    expect(range("2026-11-30", "2026-12-06", "fr")).toBe("30 nov.–6 déc. 2026");
    expect(range("2026-12-01", "2026-12-06", "fr")).toBe("1er–6 déc. 2026");
    expect(range("2026-11-25", "2026-12-01", "fr")).toBe("25 nov.–1er déc. 2026");
    expect(range("2026-12-28", "2027-01-03", "en")).toBe("28 Dec 2026–3 Jan 2027");
    expect(range("2026-11-30", "2026-12-06", "ar")).toMatch(/^30 نوفمبر–6 ديسمبر/);
  });
});

describe("formatMonth", () => {
  it("writes a billed month out in each language, the month that was given", () => {
    expect(formatMonth("2026-12", "fr")).toBe("décembre 2026");
    expect(formatMonth("2026-01", "en")).toBe("January 2026");
    expect(formatMonth("2026-12", "ar")).toBe("ديسمبر 2026");
  });
});
