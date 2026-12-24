import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressSearchAnswer, AddressSuggestion } from "../data/ports";
import {
  createAddressSearcher,
  resetSearchPause,
  SEARCH_DELAY_MS,
  SEARCH_PAUSE_MS,
} from "./address-search";

const PLACE: AddressSuggestion = {
  name: "Rue de Rome",
  area: "Tunis",
  text: "Rue de Rome, Tunis",
  pin: { x: 10.18, y: 36.8 },
  zoneId: null,
};
const ok: AddressSearchAnswer = { status: "ok", suggestions: [PLACE] };

function setup(initial = "") {
  const calls: { text: string; signal: AbortSignal; answer: (a: AddressSearchAnswer) => void }[] =
    [];
  const results = vi.fn<(found: AddressSuggestion[] | null) => void>();
  const searcher = createAddressSearcher({
    initial,
    search: (text, signal) => new Promise((answer) => void calls.push({ text, signal, answer })),
    onResults: results,
  });
  return { searcher, calls, results };
}
const pause = (ms = SEARCH_DELAY_MS) => vi.advanceTimersByTimeAsync(ms);

describe("CMD-02: the address search of a field", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetSearchPause();
  });
  afterEach(() => vi.useRealTimers());

  it("CMD-02: asks once, 300 ms after the last key, from 3 characters", async () => {
    const { searcher, calls, results } = setup();
    searcher.type("ru");
    await pause();
    searcher.type("rue");
    await pause(SEARCH_DELAY_MS - 1);
    searcher.type("rue d ");
    await pause(SEARCH_DELAY_MS - 1);
    expect(calls).toHaveLength(0);
    await pause(1);
    expect(calls.map((c) => c.text)).toEqual(["rue d"]);
    calls[0]!.answer(ok);
    await pause(0);
    expect(results).toHaveBeenLastCalledWith([PLACE]);
  });

  it("CMD-02: asks nothing for the opening text, a filled text or an unchanged one", async () => {
    const { searcher, calls } = setup("12 rue de Rome");
    searcher.type("12 rue de Rome ");
    searcher.fill("Avenue de Carthage");
    searcher.type("Avenue de Carthage");
    await pause(1_000);
    expect(calls).toHaveLength(0);
  });

  it("CMD-02: a newer text aborts the older request and ignores its late answer", async () => {
    const { searcher, calls, results } = setup();
    searcher.type("rue de");
    await pause();
    searcher.type("rue de Rome");
    expect(calls[0]!.signal.aborted).toBe(true);
    results.mockClear();
    calls[0]!.answer(ok);
    await pause(0);
    expect(results).not.toHaveBeenCalled();
    await pause();
    expect(calls).toHaveLength(2);
  });

  it("CMD-02: off or failed shows nothing and asks nothing for 30 s, in every field", async () => {
    const first = setup();
    first.searcher.type("rue de");
    await pause();
    first.calls[0]!.answer({ status: "unavailable" });
    await pause(0);
    expect(first.results.mock.calls.every(([found]) => found === null)).toBe(true);
    const other = setup();
    other.searcher.type("avenue");
    await pause(1_000);
    expect(other.calls).toHaveLength(0);
    await pause(SEARCH_PAUSE_MS);
    other.searcher.type("avenue de");
    await pause();
    expect(other.calls).toHaveLength(1);
  });

  it("CMD-02: a text over the contract's 200 characters is not sent", async () => {
    const { searcher, calls } = setup();
    searcher.type("a".repeat(201));
    await pause();
    expect(calls).toHaveLength(0);
  });
});
