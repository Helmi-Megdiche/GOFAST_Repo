import { describe, expect, it } from "vitest";
import { CLAIM_DUE_SOON_HOURS, CLAIM_MESSAGE_MAX_CHARS } from "../order/constants";
import {
  CLAIM_CATEGORIES,
  canReopen,
  canReply,
  claimAnswerDueMs,
  claimMessageProblem,
  claimStateOf,
  type ClaimState,
  isClaimCategory,
  reopenableUntilMs,
} from "./state";

// The clock is an argument (RV-08): every instant below is built from one closing time.
const CLOSED_AT = Date.UTC(2026, 10, 2, 9, 30);
const WINDOW = 30 * 24 * 3_600_000;
const resolved = {
  status: "resolved" as const,
  closedAt: new Date(CLOSED_AT).toISOString(),
  reopenDays: 30,
};

describe("GH-24 R804: the state of a claim", () => {
  it("open and toComplete are what is stored, whatever the time", () => {
    for (const status of ["open", "toComplete"] as const)
      expect(
        claimStateOf({ status, closedAt: null, reopenDays: 30 }, CLOSED_AT + 400 * WINDOW),
      ).toBe(status);
  });

  it("resolved until the window ends, archived EXACTLY at closed_at + 30 days (one millisecond before is still resolved)", () => {
    expect(claimStateOf(resolved, CLOSED_AT)).toBe("resolved");
    expect(claimStateOf(resolved, CLOSED_AT + WINDOW - 1)).toBe("resolved");
    expect(claimStateOf(resolved, CLOSED_AT + WINDOW)).toBe("archived");
  });

  it("R804: archived at closed_at + the claim's own days (7)", () => {
    const short = { ...resolved, reopenDays: 7 };
    const end = CLOSED_AT + 7 * 24 * 3_600_000;
    expect(claimStateOf(short, end - 1)).toBe("resolved");
    expect(claimStateOf(short, end)).toBe("archived");
    expect(reopenableUntilMs(short)).toBe(end);
  });

  it("archived_at set means archived (the web mock sets it; the API never does)", () => {
    expect(
      claimStateOf({ ...resolved, archivedAt: new Date(CLOSED_AT).toISOString() }, CLOSED_AT),
    ).toBe("archived");
  });

  it("RV-23: a resolved claim with no closing time never starts its window: it is archived, never reopenable forever", () => {
    expect(claimStateOf({ status: "resolved", closedAt: null, reopenDays: 30 }, CLOSED_AT)).toBe(
      "archived",
    );
    expect(reopenableUntilMs({ status: "resolved", closedAt: null, reopenDays: 30 })).toBeNull();
  });

  it("reopenableUntilMs is the end of the window for a resolved claim, null otherwise", () => {
    expect(reopenableUntilMs(resolved)).toBe(CLOSED_AT + WINDOW);
    expect(reopenableUntilMs({ status: "open", closedAt: null, reopenDays: 30 })).toBeNull();
  });

  it("a reply only while open or toComplete; a reopen only while resolved (every state checked)", () => {
    const states: ClaimState[] = ["open", "toComplete", "resolved", "archived"];
    expect(states.filter(canReply)).toEqual(["open", "toComplete"]);
    expect(states.filter(canReopen)).toEqual(["resolved"]);
  });
});

describe("GH-24 G-14 PROVISIONAL: the categories and the message cap", () => {
  it("the five categories of the mockups, and nothing else", () => {
    expect([...CLAIM_CATEGORIES]).toEqual(["damage", "loss", "delay", "billing", "other"]);
    for (const c of CLAIM_CATEGORIES) expect(isClaimCategory(c)).toBe(true);
    for (const c of ["", "Damage", "damage ", "refund", "__proto__", "toString"])
      expect(isClaimCategory(c)).toBe(false);
  });

  it("the message cap is a technical value (RV-07, unsourced): 2 000 characters", () => {
    expect(CLAIM_MESSAGE_MAX_CHARS).toBe(2000);
  });
});

describe("GH-24 B4 RV-22: the message, checked trimmed, smallest breaking input each", () => {
  it("a NUL is invalid, blank is minLength, one code point over the cap is maxLength, the cap itself passes", () => {
    expect(claimMessageProblem("a\u0000")).toBe("invalid");
    for (const blank of ["", " ", "\n\t "]) expect(claimMessageProblem(blank)).toBe("minLength");
    expect(claimMessageProblem("x".repeat(CLAIM_MESSAGE_MAX_CHARS))).toBeNull();
    expect(claimMessageProblem("x".repeat(CLAIM_MESSAGE_MAX_CHARS + 1))).toBe("maxLength");
    // the domain rule trims first (the contract caps the text as sent: the guard answers that case before the service)
    expect(claimMessageProblem(`  ${"x".repeat(CLAIM_MESSAGE_MAX_CHARS)}  `)).toBeNull();
    // code points, not UTF-16 units: 2 000 emoji pass (JavaScript length 4 000), 2 001 do not
    expect(claimMessageProblem("😀".repeat(CLAIM_MESSAGE_MAX_CHARS))).toBeNull();
    expect(claimMessageProblem("😀".repeat(CLAIM_MESSAGE_MAX_CHARS + 1))).toBe("maxLength");
  });
});

describe("BO-12 R804: when an answer is due", () => {
  it.each([48, 72])("R804: %i hours after the customer started to wait; else nothing", (hours) => {
    expect(claimAnswerDueMs(CLOSED_AT, hours)).toBe(CLOSED_AT + hours * 3_600_000);
    expect(claimAnswerDueMs(null, hours)).toBeNull();
  });

  it("due soon from 4 hours before (PROVISIONAL, the cahier gives no figure)", () => {
    expect(CLAIM_DUE_SOON_HOURS).toBe(4);
  });

  it("a shorter cap than a message's can be asked (the reply templates)", () => {
    expect(claimMessageProblem("x".repeat(80), 80)).toBeNull();
    expect(claimMessageProblem("x".repeat(81), 80)).toBe("maxLength");
  });
});
