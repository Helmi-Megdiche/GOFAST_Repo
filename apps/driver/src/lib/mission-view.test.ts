import { describe, expect, it } from "vitest";
import type { Mission } from "@/lib/data";
import type { QueueItem } from "./offline-queue";
import { missionView } from "./mission-view";

const of = (status: Mission["status"], id = "m1") => ({ id, status }) as Mission;
const item = (kind: string, missionId = "m1") => ({ kind, missionId }) as QueueItem;
const status = (...args: Parameters<typeof missionView>) => missionView(...args)[0]!.status;

describe("LIV-10 the mission the screens see", () => {
  it("LIV-10 a kept or answered arrival makes an accepted mission arrived", () => {
    expect(status([of("accepted")], [item("arrival")], {})).toBe("arrived");
    expect(status([of("accepted")], [], { m1: "arrived" })).toBe("arrived");
  });

  it.each(["pickup", "pickupFailure"])("LIV-10 R502 a kept %s finishes the mission", (kind) => {
    expect(status([of("arrived")], [item(kind)], {})).toBe("finished");
    expect(status([of("accepted")], [item("arrival"), item(kind)], {})).toBe("finished");
  });

  it("LIV-10 an answered end finishes it, against a list read before the answer", () => {
    expect(status([of("arrived")], [], { m1: "ended" })).toBe("finished");
  });

  it("LIV-10 nothing kept, another mission, proofs and cash change nothing", () => {
    const missions = [of("accepted")];
    const same = missionView(
      missions,
      [item("arrival", "m2"), item("proof"), item("failure"), item("cash")],
      { m2: "ended" },
    );
    expect(same[0]).toBe(missions[0]);
  });

  it("LIV-10 an offer or a mission over on the server is left as it is", () => {
    for (const s of ["proposed", "finished", "refused", "expired"] as const)
      expect(status([of(s)], [item("arrival")], { m1: "ended" })).toBe(s);
  });
});
