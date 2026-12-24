import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/lib/data/session";
import { loadDraft, updateDraft } from "@/lib/order/draft";
import { PREPARE_BUDGET_MS, prepareSender } from "./prepare-sender";

const port = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn(), checkZone: vi.fn() }));
vi.mock("@/lib/data", () => ({
  profilePort: () => ({ get: port.get }),
  addressBookPort: () => ({ list: port.list }),
  pricingPort: () => ({ checkZone: port.checkZone }),
}));

const session = { accountId: "a1", userId: "a1" } as Session;
const saved = { text: "Avenue Habib Bourguiba", landmark: "2e étage", pin: { x: 10.18, y: 36.8 } };

beforeEach(() => {
  localStorage.clear();
  port.get.mockResolvedValue({ name: "Amel B.", phone: "+21650000000" });
  port.list.mockResolvedValue({ addresses: [saved], recipients: [] });
  port.checkZone.mockResolvedValue({ status: "in-zone", zone: "z1", services: ["standard"] });
});
afterEach(() => vi.useRealTimers());

describe("APP-02 the sender filled from the account", () => {
  it("APP-02 fills name, phone, the first saved address with its zone, and a slot", async () => {
    await prepareSender(session);
    const { sender } = loadDraft()!;
    expect(sender).toMatchObject({ name: "Amel B.", phone: "+21650000000" });
    expect(sender.address).toMatchObject({
      text: saved.text,
      landmark: saved.landmark,
      zoneId: "z1",
      confirmed: true,
    });
    expect(sender.slot).not.toBeNull();
  });

  it("APP-02 never writes over what is typed", async () => {
    updateDraft((draft) => ({
      ...draft,
      sender: {
        ...draft.sender,
        name: "Sami",
        address: { ...draft.sender.address, text: "Rue de Rome" },
      },
    }));
    await prepareSender(session);
    expect(loadDraft()!.sender).toMatchObject({ name: "Sami", address: { text: "Rue de Rome" } });
    expect(port.list).not.toHaveBeenCalled();
  });

  it("R202 leaves a draft that waits for an order answer", async () => {
    updateDraft((draft) => ({ ...draft, pendingSubmit: { fingerprint: "f" } }));
    await prepareSender(session);
    expect(port.get).not.toHaveBeenCalled();
    expect(loadDraft()!.sender.slot).toBeNull();
  });

  it("APP-02 failed reads leave the form to fill by hand", async () => {
    port.get.mockRejectedValue(new Error("offline"));
    port.list.mockRejectedValue(new Error("offline"));
    await prepareSender(session);
    expect(loadDraft()!.sender).toMatchObject({ name: "", phone: "" });
  });

  it("APP-02 drops an answer that comes after the budget", async () => {
    vi.useFakeTimers();
    let answer: (value: unknown) => void = () => {};
    port.get.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const done = prepareSender(session);
    await vi.advanceTimersByTimeAsync(PREPARE_BUDGET_MS);
    await done;
    answer({ name: "Late", phone: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(loadDraft()!.sender.name).toBe("");
  });
});
