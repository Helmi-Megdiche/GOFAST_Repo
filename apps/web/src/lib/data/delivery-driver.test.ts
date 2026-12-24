import { beforeEach, describe, expect, it } from "vitest";
import { useMemoryStorage } from "../storage";
import { mockOrderDriver, mockRecipientDriver, NO_DRIVER } from "./delivery-driver";
import {
  FIXTURE_ENDED_TOKEN,
  FIXTURE_FAILED_TOKEN,
  FIXTURE_RECIPIENT_TOKEN,
} from "./fixtures/tracking";
import type { Session } from "./session";

const customer = { accountId: "acc-customer", userId: "u1" } as unknown as Session;
const NOW = Date.parse("2026-12-24T13:00:00Z");

beforeEach(() => {
  useMemoryStorage();
});

describe("SUI-06 mock driver", () => {
  it("SUI-06 is on the way with a fake first name and a Tunis position while the order is in transit", async () => {
    const driver = await mockRecipientDriver(FIXTURE_RECIPIENT_TOKEN, NOW);
    expect(driver!.state).toBe("onTheWay");
    expect(driver!.firstName).toBe("Sami");
    expect(driver!.position!.lat).toBeGreaterThan(36.7);
    expect(driver!.position!.lat).toBeLessThan(36.9);
    expect(driver!.position!.lng).toBeGreaterThan(10.1);
    expect(driver!.position!.lng).toBeLessThan(10.3);
    expect(NOW - Date.parse(driver!.position!.atUtc)).toBeLessThan(300_000);
    expect(driver!.destination).not.toBeNull();
  });

  it("SUI-06 gives the same answer to the owner of the order", async () => {
    const driver = await mockOrderDriver(customer, "FG-7K4M-2QXP", NOW);
    expect(driver!.state).toBe("onTheWay");
  });

  it("SUI-06 is none for a parcel waiting after a failure and an ended order, null for a dead link and another account", async () => {
    expect(await mockRecipientDriver(FIXTURE_FAILED_TOKEN, NOW)).toEqual(NO_DRIVER);
    expect(await mockRecipientDriver(FIXTURE_ENDED_TOKEN, NOW)).toEqual(NO_DRIVER);
    expect(await mockRecipientDriver("AAAAAAAAAAAAAAAAAAAAAA", NOW)).toBeNull();
    const other = { accountId: "acc-nobody" } as unknown as Session;
    expect(await mockOrderDriver(other, "FG-7K4M-2QXP", NOW)).toBeNull();
    expect(await mockOrderDriver(customer, "FG-5A1D-0008", NOW)).toEqual(NO_DRIVER);
  });
});
