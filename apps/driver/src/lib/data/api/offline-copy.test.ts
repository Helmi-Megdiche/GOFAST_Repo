import { beforeEach, describe, expect, it, vi } from "vitest";
import { memoryVault } from "@fastgo/native/testing";
import { FIXTURE_MISSIONS } from "../fixtures/missions";
import { OFFLINE_OPEN_MS, createOfflineCopy } from "./offline-copy";

const DEVICE = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-12-09T10:00:00Z");
const session = { driverId: "d1", firstName: "Sami", deviceId: DEVICE, managerPhone: null };
const duty = { onDuty: true, since: "2026-12-09T09:00:00.000Z" };
const base = FIXTURE_MISSIONS[0]!;
const mission = (id: string, status: "accepted" | "arrived" | "finished" | "proposed") => ({
  ...base,
  id,
  status,
});

let now = NOW;
const make = (kept = memoryVault(), deviceId = DEVICE) => ({
  copy: createOfflineCopy({ vault: kept.vault, deviceId: () => deviceId, now: () => now }),
  kept,
});

async function signedIn() {
  const made = make();
  await made.copy.start(session, "tok-1");
  return made;
}

beforeEach(() => {
  now = NOW;
  localStorage.clear();
  sessionStorage.clear();
});

describe("LIV-10 #612 the copy that opens the app without network", () => {
  it("LIV-10 #612 gives the session back after a restart, to the same token only", async () => {
    const { kept } = await signedIn();
    const later = make(kept).copy;
    expect(await later.session("tok-1")).toEqual(session);
    expect(await later.session("tok-2")).toBeNull();
  });

  it("LIV-10 #612 never holds the token itself", async () => {
    const { kept } = await signedIn();
    expect(JSON.stringify(kept.state.stored)).not.toContain("tok-1");
  });

  it("LIV-10 #612 no copy, or one of another device: null", async () => {
    expect(await make().copy.session("tok-1")).toBeNull();
    const { kept } = await signedIn();
    expect(await make(kept, "other").copy.session("tok-1")).toBeNull();
  });

  it.each([
    "not json",
    "{}",
    "null",
    JSON.stringify({ v: 2 }),
    JSON.stringify({
      v: 1,
      tokenHash: "h",
      driverId: "d1",
      firstName: "S",
      signedInAt: NOW,
      duty: null,
      missions: [{ id: 3 }],
    }),
  ])("LIV-10 #612 a damaged copy (%s) is wiped", async (token) => {
    const { copy, kept } = make(memoryVault({ token, deviceId: DEVICE }));
    expect(await copy.session("tok-1")).toBeNull();
    expect(kept.state.stored).toBeNull();
  });

  it("LIV-10 #612 12 h after the sign-in it opens nothing; a sign-in in the future is not believed", async () => {
    const { copy, kept } = await signedIn();
    await copy.saveMissions("d1", { duty, missions: [mission("m1", "accepted")] });
    now = NOW - 5 * 60_000;
    expect(await copy.session("tok-1")).toEqual(session);
    now = NOW - 5 * 60_000 - 1;
    expect(await copy.session("tok-1")).toBeNull();
    now = NOW + OFFLINE_OPEN_MS - 1;
    expect(await copy.session("tok-1")).toEqual(session);
    now = NOW + OFFLINE_OPEN_MS;
    expect(await copy.session("tok-1")).toBeNull();
    expect(await copy.missions("d1")).toBeNull();
    // The names and addresses do not stay on the phone.
    expect(kept.state.stored).toBeNull();
  });

  it("LIV-10 #612 keeps the accepted and arrived missions, none off duty", async () => {
    const { copy, kept } = await signedIn();
    expect(await copy.missions("d1")).toBeNull();
    await copy.saveMissions("d1", {
      duty,
      missions: [
        mission("m1", "accepted"),
        mission("m2", "arrived"),
        mission("m3", "finished"),
        mission("m4", "proposed"),
      ],
    });
    const read = await make(kept).copy.missions("d1");
    expect(read?.duty).toEqual(duty);
    expect(read?.missions.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(await copy.missions("d2")).toBeNull();
    const off = { onDuty: false, since: null };
    await copy.saveMissions("d1", { duty: off, missions: [mission("m1", "accepted")] });
    expect(await copy.missions("d1")).toEqual({ duty: off, missions: [] });
  });

  it("LIV-10 #612 writes only when something changed, and only for the signed-in driver", async () => {
    const { copy, kept } = await signedIn();
    const write = vi.spyOn(kept.vault, "write");
    const read = { duty, missions: [mission("m1", "accepted")] };
    await copy.saveMissions("d1", read);
    await copy.saveMissions("d1", structuredClone(read));
    await copy.saveMissions("d2", { duty, missions: [] });
    expect(write).toHaveBeenCalledTimes(1);
    await copy.clear();
    await copy.saveMissions("d1", read);
    expect(write).toHaveBeenCalledTimes(1);
    expect(kept.state.stored).toBeNull();
  });

  it("LIV-10 #612 the vault operations run in call order", async () => {
    const kept = memoryVault();
    const write = kept.vault.write;
    kept.vault.write = async (value) => {
      await new Promise((r) => setTimeout(r, 1));
      await write(value);
    };
    const { copy } = make(kept);
    void copy.start(session, "tok-1");
    void copy.saveMissions("d1", { duty, missions: [] });
    await copy.clear();
    expect(kept.state.stored).toBeNull();
    expect(await copy.session("tok-1")).toBeNull();
  });

  it("LIV-10 #612 a Keystore that fails means no copy, never an error, and no older one back", async () => {
    const { copy, kept } = await signedIn();
    kept.vault.write = () => Promise.reject(new Error("keystore"));
    await expect(
      copy.saveMissions("d1", { duty, missions: [mission("m1", "accepted")] }),
    ).resolves.toBeUndefined();
    expect(await copy.session("tok-1")).toBeNull();
    expect(kept.state.stored).toBeNull();
    const broken = memoryVault();
    broken.vault.read = () => Promise.reject(new Error("keystore"));
    broken.vault.clear = () => Promise.reject(new Error("keystore"));
    await expect(make(broken).copy.session("tok-1")).resolves.toBeNull();
    await expect(make(broken).copy.clear()).resolves.toBeUndefined();
  });

  it("LIV-10 R402 #612 nothing of it goes to the web storage", async () => {
    const { copy } = await signedIn();
    await copy.saveMissions("d1", { duty, missions: [mission("m1", "accepted")] });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });
});

describe("AL20 the manager's number in the copy", () => {
  const PHONE = "+21620000000";

  it("is kept, so the call works after an offline start", async () => {
    const { copy, kept } = make();
    await copy.start({ ...session, managerPhone: PHONE }, "tok-1");
    expect(await make(kept).copy.session("tok-1")).toEqual({ ...session, managerPhone: PHONE });
  });

  it("a copy written before this field stays valid and reads null", async () => {
    const { kept } = await signedIn();
    const old = JSON.parse(kept.state.stored!.token) as Record<string, unknown>;
    delete old.managerPhone;
    expect(old.v).toBe(1);
    kept.state.stored = { ...kept.state.stored!, token: JSON.stringify(old) };
    expect(await make(kept).copy.session("tok-1")).toEqual(session);
  });

  it("another number updates the copy of that driver only", async () => {
    const { copy, kept } = await signedIn();
    await copy.saveManagerPhone("d2", PHONE);
    expect((await make(kept).copy.session("tok-1"))?.managerPhone).toBeNull();
    await copy.saveManagerPhone("d1", PHONE);
    expect((await make(kept).copy.session("tok-1"))?.managerPhone).toBe(PHONE);
  });
});
