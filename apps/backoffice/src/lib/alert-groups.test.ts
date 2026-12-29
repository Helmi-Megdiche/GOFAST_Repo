import { describe, expect, it } from "vitest";
import {
  alertList,
  groupAlerts,
  rowsShown,
  sendEach,
  stopsAfterAlert,
  stopsFromGroup,
  handledCount,
} from "./alert-groups";
import type { StaffAlert } from "./alerts";
import { ALERT_KINDS } from "./live";

const alert = (id: string, over: Partial<StaffAlert> = {}): StaffAlert => ({
  id,
  kind: "confirmationWaiting",
  rule: "R210",
  recipient_role: "agent",
  driver: null,
  order_id: null,
  tracking_number: null,
  created_at: "2026-12-18T10:00:00Z",
  state: "open",
  handled_at: null,
  handled_by: null,
  ...over,
});
const TODAY = "2026-12-18";
const shape = (days: ReturnType<typeof groupAlerts>) =>
  days.map((d) => [d.day, d.groups.map((g) => [g.kind, g.items.map((a) => a.id)])]);

describe("RA7 the groups", () => {
  it("cuts by kind and by the Tunis day: one alert on each side of midnight makes two", () => {
    // 23:00 UTC is midnight in Tunis.
    const days = groupAlerts(
      [
        alert("after", { created_at: "2026-12-17T23:05:00Z" }),
        alert("before", { created_at: "2026-12-17T22:55:00Z" }),
      ],
      null,
      TODAY,
    );
    expect(shape(days)).toEqual([
      ["2026-12-18", [["confirmationWaiting", ["after"]]]],
      ["2026-12-17", [["confirmationWaiting", ["before"]]]],
    ]);
  });

  it("orders a day by gravity, then by the newest alert, and keeps the oldest time", () => {
    const [day] = groupAlerts(
      [
        alert("ttn", { kind: "ttnDown", created_at: "2026-12-18T13:00:00Z" }),
        alert("claim", { kind: "claimAnswerLate", created_at: "2026-12-18T12:00:00Z" }),
        alert("far", { kind: "proofFar", created_at: "2026-12-18T11:00:00Z" }),
        alert("a", { created_at: "2026-12-18T10:00:00Z" }),
        alert("b", { created_at: "2026-12-18T08:00:00Z", state: "handled" }),
      ],
      null,
      TODAY,
    );
    expect(day!.groups.map((g) => g.kind)).toEqual([
      "confirmationWaiting",
      "claimAnswerLate",
      "proofFar",
      "ttnDown",
    ]);
    expect(day!.groups[0]!.oldest).toBe("2026-12-18T08:00:00Z");
    expect(day!.groups[0]!.open.map((a) => a.id)).toEqual(["a"]);
    expect(day!.groups[0]!.partial).toBe(false);
  });

  it("with more pages, only the day of the last alert read can miss some", () => {
    const days = groupAlerts(
      [alert("a"), alert("b", { created_at: "2026-12-17T10:00:00Z" })],
      "2026-12-17T10:00:00Z",
      TODAY,
    );
    expect(days.map((d) => d.groups[0]!.partial)).toEqual([false, true]);
  });

  it("shows three rows of a long group, or all of four", () => {
    const rows = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id }));
    const ids = (shown: readonly { id: string }[]) => shown.map((r) => r.id).join("");
    expect(ids(rowsShown(rows, false))).toBe("abc");
    expect(ids(rowsShown(rows, true))).toBe("abcdef");
    expect(ids(rowsShown(rows.slice(0, 4), false))).toBe("abcd");
    // Seen before a newer one arrived: it stays.
    expect(ids(rowsShown(rows, false, new Set(["e"])))).toBe("abce");
  });
});

describe("RA7 where the focus goes", () => {
  const days = groupAlerts(
    [
      alert("a1"),
      alert("a2"),
      alert("p", { kind: "proofFar" }),
      alert("t1", { kind: "ttnDown" }),
      alert("t2", { kind: "ttnDown" }),
    ],
    null,
    TODAY,
  );
  it("goes to the next row of the group, then to the next row or group", () => {
    expect(stopsAfterAlert(days, "a1")).toEqual([
      { alert: "a2" },
      { alert: "p" },
      { group: "2026-12-18|ttnDown" },
      { alert: "t1" },
      { alert: "t2" },
    ]);
    expect(stopsAfterAlert(days, "t2")).toEqual([]);
  });
  it("after a whole group, goes to what is left of it, then on", () => {
    expect(stopsFromGroup(days, "2026-12-18|ttnDown")).toEqual([
      { group: "2026-12-18|ttnDown" },
      { alert: "t1" },
      { alert: "t2" },
    ]);
    expect(stopsFromGroup(days, "nothing")).toEqual([]);
  });
});

describe("RA7 the list of a kind", () => {
  it("leads to a filtered list only where one exists and the role may open it", () => {
    expect(alertList("confirmationWaiting", "agent")).toBe("/a-confirmer");
    expect(alertList("ttnRejected", "accountant")).toBe("/factures?vue=ttnRefused");
    expect(alertList("cashGap", "accountant")).toBe("/caisses?status=counted&status=gapPending");
    expect(alertList("confirmationWaiting", "accountant")).toBeNull();
    // No list is filtered to these: dispatch has no filter, and the claims "due soon" also holds claims not yet late.
    for (const kind of [
      "noDriverFound",
      "claimAnswerLate",
      "proofFar",
      "ttnCreditNoteRejected",
      "vehiclePaperEnding",
    ] as const)
      expect(alertList(kind, "admin")).toBeNull();
    expect(ALERT_KINDS.filter((k) => alertList(k, "admin")).length).toBeGreaterThan(5);
  });
});

describe("RA7 marking a whole group", () => {
  const ids = Array.from({ length: 10 }, (_, i) => `id${i}`);
  it("sends every id, a few at a time, and counts as it goes", async () => {
    let running = 0;
    let most = 0;
    const counts: number[] = [];
    const result = await sendEach(
      ids,
      async () => {
        most = Math.max(most, ++running);
        await Promise.resolve();
        running--;
        return { status: "ok" as const };
      },
      (n) => counts.push(n),
      3,
    );
    expect(result.failure).toBeNull();
    expect([...result.done].sort()).toEqual(ids);
    expect(most).toBe(3);
    expect(counts).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
  it("stops at the first refusal or cut: nothing new is sent, the answers in flight are counted", async () => {
    const sent: string[] = [];
    const result = await sendEach(
      ids,
      async (id) => {
        sent.push(id);
        return id === "id2" ? { status: "unavailable" as const } : { status: "ok" as const };
      },
      undefined,
      2,
    );
    expect(result.failure).toEqual({ status: "unavailable" });
    expect(sent.length).toBeLessThan(ids.length);
    expect(result.done).toEqual(sent.filter((id) => id !== "id2"));
  });
});

describe("RA7 how many were marked after a run that stopped", () => {
  const page = (items: [string, string][], nextCursor: string | null = null) => ({
    items: items.map(([id, state]) => ({ id, state })),
    nextCursor,
  });
  it("counts the answers and what a fresh read says of the others", () => {
    expect(handledCount(["a", "b", "c"], ["a"], page([["c", "open"]]), true)).toBe(2);
    expect(
      handledCount(
        ["a", "b"],
        [],
        page([
          ["a", "handled"],
          ["b", "open"],
        ]),
        false,
      ),
    ).toBe(1);
  });
  it("claims no number when one cannot be told", () => {
    expect(handledCount(["a", "b"], ["a"], null, true)).toBeNull();
    expect(handledCount(["a", "b"], ["a"], page([], "next"), true)).toBeNull();
    expect(handledCount(["a", "b"], ["a"], page([]), false)).toBeNull();
    // All answered: no read needed.
    expect(handledCount(["a"], ["a"], null, true)).toBe(1);
  });
});
