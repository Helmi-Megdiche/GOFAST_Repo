import { describe, expect, it } from "vitest";
import { ORDER_NEXT, type OrderStatus } from "../states";
import {
  CANCEL_OPTIONS,
  autoConfirmBlocks,
  canAutoConfirm,
  cancelFeeOf,
  cancelOption,
  holdReasonsOf,
  type HoldReason,
} from "./cancel";

// GH-22 (PR 4b-2b): R212 and R209 as pure rules, moved from the web mock (R212) or written here (R209).

describe("R212 cancelOption: what the client may do with an order", () => {
  const arrived = { arrivedAt: 1 };
  const notArrived = { arrivedAt: null };
  const rows: Array<[OrderStatus, { arrivedAt: number | null } | null, string]> = [
    ["received", null, "free"],
    ["confirmed", null, "free"],
    ["assigned", null, "free"],
    ["assigned", notArrived, "free"],
    ["assigned", arrived, "withFee"],
    ["pickup_failed", null, "mayHaveFee"],
    ["pickup_failed", arrived, "mayHaveFee"],
    ["picked_up", arrived, "claimOnly"],
    ["in_transit", null, "claimOnly"],
    ["delivered", null, "none"],
    ["partially_delivered", null, "none"],
    ["returned", null, "none"],
    ["lost", null, "none"],
    ["canceled", null, "none"],
  ];
  it.each(rows)("R212 %s with mission %j gives %s", (status, mission, expected) => {
    expect(cancelOption({ status }, mission)).toBe(expected);
  });
});

describe("R212 cancelFeeOf: the CancelFee of the contract", () => {
  it("free is none, withFee is applies, mayHaveFee is backOfficeDecides", () => {
    expect(cancelFeeOf("free")).toBe("none");
    expect(cancelFeeOf("withFee")).toBe("applies");
    expect(cancelFeeOf("mayHaveFee")).toBe("backOfficeDecides");
  });
  it("claimOnly and none have no fee: they are refusals, not a fee", () => {
    expect(cancelFeeOf("claimOnly")).toBeNull();
    expect(cancelFeeOf("none")).toBeNull();
  });
});

describe("R209 canAutoConfirm: the checks, and which null lines are allowed", () => {
  const ok = {
    status: "received" as OrderStatus,
    phoneVerified: true,
    accountActive: true,
    addressesPinned: true,
    totalMillimes: 100_000,
    capMillimes: 100_000 as number | null,
    holdReasons: [] as HoldReason[],
    lines: [
      { kind: "base", millimes: 6000 },
      { kind: "vat", millimes: null },
      { kind: "stamp", millimes: null },
    ],
  };
  it("confirms a verified, active customer with both addresses pinned, at the cap exactly (the cap is included)", () => {
    expect(canAutoConfirm(ok)).toBe(true);
  });
  it.each([
    ["the phone is not verified", { phoneVerified: false }],
    ["the account is not active", { accountActive: false }],
    ["an address is not pinned", { addressesPinned: false }],
    ["the total is above the cap", { totalMillimes: 100_001 }],
    ["no cap is set (nothing is invented)", { capMillimes: null }],
    ["R209 BO-05: the customer has a late payment", { holdReasons: ["latePayment" as const] }],
    [
      "R209 BO-05: the customer has repeated refusals",
      { holdReasons: ["repeatedRefusals" as const] },
    ],
    ["the order is not received", { status: "confirmed" as OrderStatus }],
    [
      "a line other than vat and stamp has no amount (Q11)",
      {
        lines: [
          { kind: "base", millimes: null },
          { kind: "vat", millimes: null },
        ],
      },
    ],
    ["a distance line has no amount", { lines: [{ kind: "distance", millimes: null }] }],
  ])("does not confirm when %s", (_name, over) => {
    expect(canAutoConfirm({ ...ok, ...over })).toBe(false);
  });
  it("a null vat or stamp line does not block it (GOFAST has not confirmed them), a negative discount line neither", () => {
    expect(
      canAutoConfirm({
        ...ok,
        lines: [
          { kind: "base", millimes: 6000 },
          { kind: "discount", millimes: -500 },
          { kind: "vat", millimes: null },
        ],
      }),
    ).toBe(true);
  });
});

describe("GH-120a CANCEL_OPTIONS: the list the contract copies", () => {
  const statuses = Object.keys(ORDER_NEXT) as OrderStatus[];
  it("lists every value cancelOption can answer, and each of them is reachable", () => {
    const answered = new Set(
      statuses.flatMap((status) => [
        cancelOption({ status }, null),
        cancelOption({ status }, { arrivedAt: 1 }),
      ]),
    );
    expect([...answered].sort()).toEqual([...CANCEL_OPTIONS].sort());
  });
});

describe("R209 BO-05 holdReasonsOf: why the system leaves an order to an agent", () => {
  it.each([
    ["nothing to report", false, 0, 3, []],
    ["a late payment alone", true, 0, 3, ["latePayment"]],
    ["one refusal below the limit", false, 2, 3, []],
    ["refusals exactly at the limit", false, 3, 3, ["repeatedRefusals"]],
    ["refusals above the limit", false, 4, 3, ["repeatedRefusals"]],
    ["both, the late payment first", true, 3, 3, ["latePayment", "repeatedRefusals"]],
    ["no limit: the refusal check is off", false, 1000, null, []],
    ["no limit, a late payment still holds", true, 1000, null, ["latePayment"]],
  ] as const)("R209 BO-05: %s", (_name, latePayment, refusals, refusalsLimit, expected) => {
    expect(holdReasonsOf({ latePayment, refusals, refusalsLimit })).toEqual(expected);
  });
});

describe("R209 BO-05: every cause that keeps an order waiting has its reason", () => {
  const free = {
    phoneVerified: true,
    addressesPinned: true,
    totalMillimes: 10_000,
    capMillimes: 100_000,
    lines: [{ kind: "vat", millimes: null }],
    holdReasons: [] as HoldReason[],
  };
  it("none when nothing blocks", () => expect(autoConfirmBlocks(free)).toEqual([]));
  it.each([
    [{ holdReasons: ["latePayment"] as HoldReason[] }, "latePayment"],
    [{ phoneVerified: false }, "phoneUnverified"],
    [{ addressesPinned: false }, "addressUnpinned"],
    [{ totalMillimes: 100_001 }, "amountAboveLimit"],
    [{ capMillimes: null }, "autoConfirmOff"],
    [{ lines: [{ kind: "freight", millimes: null }] }, "priceMissing"],
  ])("%o gives %s", (over, reason) => {
    expect(autoConfirmBlocks({ ...free, ...over })).toEqual([reason]);
  });
});
