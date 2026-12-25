import { describe, expect, it } from "vitest";
import { createPrefsQueue } from "./prefs-queue";

/** GH-20 (20-d, supervisor note 2): one PATCH at a time, each built from the latest wanted state. */

const START = { sms: true, email: true, offers: true };

function deferred() {
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>((r) => (resolve = r));
  return { promise, resolve };
}

/** A fake send that can loop forever must stop: a thrown send counts as a failure (RV-12). */
function capped(sent: unknown[], answer: (n: number) => Promise<boolean> | boolean) {
  return async (prefs: unknown) => {
    sent.push({ ...(prefs as object) });
    if (sent.length > 4) throw new Error("runaway: queue never settles");
    return answer(sent.length);
  };
}

describe("notification toggle queue", () => {
  it("GH-143: the person left before the answer: the second state is never sent for the next one", async () => {
    const sent: unknown[] = [];
    let answer!: (result: "left") => void;
    const queue = createPrefsQueue({
      initial: START,
      send: (prefs) => {
        sent.push(prefs);
        return new Promise((done) => (answer = done));
      },
      refresh: () => Promise.reject(new Error("nobody to ask for")),
      onState: () => {},
      onResult: () => {
        throw new Error("nobody to tell");
      },
    });
    queue.set("sms", false);
    queue.set("offers", false);
    answer("left");
    await queue.idle();
    expect(sent).toEqual([{ sms: false }]);
  });

  it("two fast toggles end with both saved, sent one at a time", async () => {
    const sent: Partial<typeof START>[] = [];
    const gates = [deferred(), deferred()];
    let inFlight = 0;
    let maxInFlight = 0;
    const results: boolean[] = [];
    const queue = createPrefsQueue({
      initial: START,
      send: async (prefs) => {
        sent.push({ ...prefs });
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const ok = await gates[sent.length - 1]!.promise;
        inFlight -= 1;
        return ok;
      },
      onState: () => undefined,
      onResult: (ok) => results.push(ok),
    });

    queue.set("sms", false);
    queue.set("email", false); // before the first answer
    expect(sent).toEqual([{ sms: false }]);
    gates[0]!.resolve(true);
    await new Promise((r) => setTimeout(r, 0));
    // Not before the first PATCH: a second one carries the change made meanwhile, and nothing else.
    expect(sent).toEqual([{ sms: false }, { email: false }]);
    gates[1]!.resolve(true);
    await queue.idle();
    expect(maxInFlight).toBe(1);
    expect(sent).toHaveLength(2);
    expect(results).toEqual([true]);
    expect(queue.wanted()).toEqual({ sms: false, email: false, offers: true });
  });

  it("a toggle back before the answer ends with the original state sent last", async () => {
    const sent: unknown[] = [];
    const queue = createPrefsQueue({
      initial: START,
      send: capped(sent, () => true),
      onState: () => undefined,
      onResult: () => undefined,
    });
    queue.set("offers", false);
    queue.set("offers", true);
    await queue.idle();
    // The first request was already in flight; the last one carries the final state of that flag.
    expect(sent.at(-1)).toEqual({ offers: true });
    expect(sent.length).toBeLessThanOrEqual(2);
    expect(queue.wanted()).toEqual(START);
  });

  it("a failure puts the toggles back to the last saved state and reports it", async () => {
    const states: unknown[] = [];
    const results: boolean[] = [];
    const sent: unknown[] = [];
    const queue = createPrefsQueue({
      initial: START,
      send: capped(sent, () => false),
      onState: (prefs) => states.push({ ...prefs }),
      onResult: (ok) => results.push(ok),
    });
    queue.set("sms", false);
    await queue.idle();
    expect(results).toEqual([false]);
    expect(sent).toHaveLength(1);
    expect(queue.wanted()).toEqual(START);
    expect(states.at(-1)).toEqual(START);
  });

  it("a failure in the middle: the first save stays, the second is refused, one result", async () => {
    const sent: unknown[] = [];
    const results: boolean[] = [];
    const gates = [deferred(), deferred()];
    const queue = createPrefsQueue({
      initial: START,
      send: capped(sent, (n) => gates[n - 1]!.promise),
      onState: () => undefined,
      onResult: (ok) => results.push(ok),
    });
    queue.set("sms", false);
    queue.set("email", false); // before the first answer
    gates[0]!.resolve(true);
    await new Promise((r) => setTimeout(r, 0));
    gates[1]!.resolve(false);
    await queue.idle();
    expect(sent).toEqual([{ sms: false }, { email: false }]);
    expect(results).toEqual([false]);
    // Back to the state of the first save: sms off, e-mail back on.
    expect(queue.wanted()).toEqual({ sms: false, email: true, offers: true });
  });

  it("a lost answer asks the server: the change was saved, the box stays checked (RV-35)", async () => {
    const sent: unknown[] = [];
    const states: unknown[] = [];
    const results: boolean[] = [];
    const queue = createPrefsQueue({
      initial: START,
      send: async (prefs) => {
        sent.push({ ...prefs });
        if (sent.length > 4) throw new Error("runaway: queue never settles");
        return "unknown";
      },
      refresh: async () => ({ sms: false, email: true, offers: true }),
      onState: (prefs) => states.push({ ...prefs }),
      onResult: (ok) => results.push(ok),
    });
    queue.set("sms", false);
    await queue.idle();
    expect(sent).toHaveLength(1);
    expect(results).toEqual([true]);
    expect(queue.wanted()).toEqual({ sms: false, email: true, offers: true });
    expect(states.at(-1)).toEqual({ sms: false, email: true, offers: true });
  });

  it("a lost answer, and the server did not save it: the box goes back and it says so (RV-35)", async () => {
    const results: boolean[] = [];
    const sent: unknown[] = [];
    const queue = createPrefsQueue({
      initial: START,
      send: async (prefs) => {
        sent.push({ ...prefs });
        if (sent.length > 4) throw new Error("runaway: queue never settles");
        return "unknown";
      },
      refresh: async () => START,
      onState: () => undefined,
      onResult: (ok) => results.push(ok),
    });
    queue.set("sms", false);
    await queue.idle();
    expect(sent).toHaveLength(1);
    expect(results).toEqual([false]);
    expect(queue.wanted()).toEqual(START);
  });

  it("a lost answer and the server cannot be asked: back to the last saved state", async () => {
    const results: boolean[] = [];
    const queue = createPrefsQueue({
      initial: START,
      send: async () => "unknown",
      refresh: async () => {
        throw new Error("still cut");
      },
      onState: () => undefined,
      onResult: (ok) => results.push(ok),
    });
    queue.set("sms", false);
    await queue.idle();
    expect(results).toEqual([false]);
    expect(queue.wanted()).toEqual(START);
  });

  it("a refusal (not a lost answer) does not ask the server", async () => {
    let asked = 0;
    const queue = createPrefsQueue({
      initial: START,
      send: async () => false,
      refresh: async () => (asked++, START),
      onState: () => undefined,
    });
    queue.set("sms", false);
    await queue.idle();
    expect(asked).toBe(0);
  });

  it("a thrown send counts as a failure, and the queue works again afterwards", async () => {
    let calls = 0;
    const queue = createPrefsQueue({
      initial: START,
      send: async () => {
        calls += 1;
        if (calls > 4) throw new Error("runaway: queue never settles");
        if (calls === 1) throw new Error("cut");
        return true;
      },
      onState: () => undefined,
      onResult: () => undefined,
    });
    queue.set("sms", false);
    await queue.idle();
    queue.set("sms", false);
    await queue.idle();
    expect(calls).toBe(2);
    expect(queue.wanted().sms).toBe(false);
  });

  it("BO-18: only the flags the person changed are sent, and the server's answer is kept", async () => {
    const sent: unknown[] = [];
    const server = { sms: false, email: true, offers: false };
    const queue = createPrefsQueue({
      initial: START,
      send: async (changes) => (sent.push(changes), server),
      onState: () => undefined,
    });
    queue.set("sms", false);
    await queue.idle();
    // offers was withdrawn elsewhere: the open page neither sends it nor keeps showing it
    expect(sent).toEqual([{ sms: false }]);
    expect(queue.wanted()).toEqual(server);
  });

  it("BO-18: a click made while the answer comes is kept over the server's answer", async () => {
    const sent: unknown[] = [];
    let answer!: (prefs: typeof START) => void;
    const queue = createPrefsQueue({
      initial: START,
      send: (changes) => {
        sent.push(changes);
        return sent.length === 1
          ? new Promise<typeof START>((done) => (answer = done))
          : Promise.resolve({ sms: false, email: false, offers: false });
      },
      onState: () => undefined,
    });
    queue.set("sms", false);
    queue.set("email", false);
    answer({ sms: false, email: true, offers: false });
    await queue.idle();
    expect(sent).toEqual([{ sms: false }, { email: false }]);
    expect(queue.wanted()).toEqual({ sms: false, email: false, offers: false });
  });

  it("BO-18: after a lost answer a click made meanwhile does not send back a flag the person never touched", async () => {
    const sent: unknown[] = [];
    let answer!: () => void;
    const queue = createPrefsQueue({
      initial: START,
      send: (changes) => {
        sent.push(changes);
        return sent.length === 1
          ? new Promise<"unknown">((done) => (answer = () => done("unknown")))
          : Promise.resolve(true);
      },
      refresh: async () => ({ sms: false, email: true, offers: false }),
      onState: () => undefined,
    });
    queue.set("sms", false);
    queue.set("email", false);
    answer();
    await queue.idle();
    expect(sent).toEqual([{ sms: false }, { email: false }]);
    expect(queue.wanted()).toEqual({ sms: false, email: false, offers: false });
  });
});
