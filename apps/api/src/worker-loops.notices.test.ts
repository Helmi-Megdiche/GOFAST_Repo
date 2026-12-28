import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "./db/index.ts";
import { startWorkerLoops, WORKER_EVERY, type WorkerEvery } from "./worker-loops.ts";

// SUI-07: the sign-in codes and the notices are two loops. The jobs are replaced: only their order and their loops are read here.

const jobs = vi.hoisted(() => ({
  codes: vi.fn(),
  whatsapp: vi.fn(),
  tracking: vi.fn(),
  slot: vi.fn(),
  weight: vi.fn(),
  recipient: vi.fn(),
  recurring: vi.fn(),
}));
vi.mock("./auth/outbox-worker.ts", () => ({ runSmsOutbox: jobs.codes }));
vi.mock("./notices/run-whatsapp.ts", () => ({ runWhatsappPass: jobs.whatsapp }));
vi.mock("./orders/tracking-sms.ts", () => ({ runTrackingSms: jobs.tracking }));
vi.mock("./orders/slot-sms.ts", () => ({
  runSlotSms: jobs.slot,
  runPurgeRecipientPositions: vi.fn(),
}));
vi.mock("./dispatch/weight-sms.ts", () => ({ runWeightSms: jobs.weight }));
vi.mock("./orders/recipient-sms.ts", () => ({ runRecipientSms: jobs.recipient }));
vi.mock("./orders/recurring-sms.ts", () => ({ runRecurringSms: jobs.recurring }));

// every other loop far away
const every = Object.fromEntries(
  Object.keys(WORKER_EVERY).map((key) => [key, 1_000_000]),
) as unknown as WorkerEvery;
/** Starts the loops and waits for `seen`, not for a time: a slow machine does fewer passes in 60 ms. */
const run = async (whatsapp: object | undefined, seen: () => void, held?: () => boolean) => {
  const loops = startWorkerLoops(
    {} as Db,
    {
      sender: { send: vi.fn(), held } as never,
      mailer: { send: vi.fn() },
      publicWebUrl: "https://app.gofast.example",
      ...(whatsapp ? { whatsapp: whatsapp as never } : {}),
    },
    { ...every, smsMs: 5 },
  );
  await vi.waitFor(seen, 4_000);
  return loops;
};

describe("SUI-07: the loops of the notices", () => {
  beforeEach(() => {
    for (const job of Object.values(jobs)) job.mockReset().mockResolvedValue(0);
  });

  it("SUI-07: a WhatsApp pass that hangs does not hold the sign-in codes", async () => {
    let release = () => {};
    jobs.whatsapp.mockReturnValue(new Promise<void>((resolve) => (release = resolve)));
    const loops = await run({}, () => expect(jobs.codes.mock.calls.length).toBeGreaterThan(2));
    expect(jobs.whatsapp).toHaveBeenCalledTimes(1);
    expect(jobs.tracking).not.toHaveBeenCalled();
    release();
    await loops.stop();
  });

  it("SUI-07: with WhatsApp, the SMS jobs after it take what it left, even when its pass fails", async () => {
    jobs.whatsapp.mockRejectedValue(new Error("broken"));
    const loops = await run({}, () => expect(jobs.recipient).toHaveBeenCalled());
    await loops.stop();
    expect(jobs.tracking.mock.calls[0]?.[5]).toBe(true);
    expect(jobs.slot.mock.calls[0]?.[4]).toBe(true);
    expect(jobs.recipient.mock.calls[0]?.[5]).toBe(true);
    expect(jobs.weight).toHaveBeenCalled();
  });

  it("SUI-07: without WhatsApp, the SMS jobs run as before", async () => {
    const loops = await run(undefined, () => expect(jobs.recipient).toHaveBeenCalled());
    await loops.stop();
    expect(jobs.whatsapp).not.toHaveBeenCalled();
    expect(jobs.codes).toHaveBeenCalled();
    expect(jobs.tracking.mock.calls[0]?.[5]).toBe(false);
    expect(jobs.slot.mock.calls[0]?.[4]).toBe(false);
    expect(jobs.recipient.mock.calls[0]?.[5]).toBe(false);
  });

  const notices = ["tracking", "slot", "weight", "recipient", "recurring"] as const;

  it("R904: while the SMS provider takes nothing no notice is prepared, and WhatsApp and the code pass (which closes expired codes) still run", async () => {
    const held = vi.fn(() => true);
    const loops = await run(
      {},
      () => expect(jobs.whatsapp.mock.calls.length).toBeGreaterThan(2),
      held,
    );
    await loops.stop();
    for (const job of notices) expect(jobs[job]).not.toHaveBeenCalled();
    expect(jobs.codes).toHaveBeenCalled();
  });

  it("R904: held is asked before each job: a refusal in one stops the ones after it", async () => {
    let held = false;
    jobs.tracking.mockImplementation(async () => void (held = true));
    const loops = await run(
      {},
      () => expect(jobs.whatsapp.mock.calls.length).toBeGreaterThan(2),
      () => held,
    );
    await loops.stop();
    expect(jobs.tracking).toHaveBeenCalledTimes(1);
    for (const job of ["slot", "weight", "recipient", "recurring"] as const)
      expect(jobs[job]).not.toHaveBeenCalled();
  });
});
