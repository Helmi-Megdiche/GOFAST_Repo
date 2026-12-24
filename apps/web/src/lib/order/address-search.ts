import type { AddressSearchAnswer, AddressSuggestion } from "../data/ports";

/** CMD-02: when the address field asks for places. Technical values. */
export const SEARCH_MIN_LENGTH = 3;
/** The contract's maxLength. */
const SEARCH_MAX_LENGTH = 200;
export const SEARCH_DELAY_MS = 300;
/** A slower answer is given up: the search is only a help. */
export const SEARCH_TIMEOUT_MS = 4_000;
/** After "off" or a failure, nothing is asked for this long. */
export const SEARCH_PAUSE_MS = 30_000;

// Shared by every field: the server is off for all of them.
let pausedUntil = 0;
export const resetSearchPause = () => {
  pausedUntil = 0;
};

/**
 * One field's search: after a pause in the typing, one request at a time, an overtaken one aborted
 * and its answer ignored. `onResults(null)` shows nothing, `[]` says no place was found.
 */
export function createAddressSearcher({
  initial,
  search,
  onResults,
}: {
  /** The text the field opens with: not asked. */
  initial: string;
  search: (text: string, signal: AbortSignal) => Promise<AddressSearchAnswer>;
  onResults: (found: AddressSuggestion[] | null) => void;
}) {
  let asked = initial.trim();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: AbortController | null = null;

  function stop() {
    clearTimeout(timer);
    running?.abort();
    running = null;
  }

  async function ask(query: string) {
    if (Date.now() < pausedUntil) return;
    const own = (running = new AbortController());
    const answer = await search(query, own.signal).catch((): AddressSearchAnswer => ({
      status: "unavailable",
    }));
    if (own.signal.aborted) return;
    running = null;
    if (answer.status === "ok") onResults(answer.suggestions);
    else pausedUntil = Date.now() + SEARCH_PAUSE_MS;
  }

  return {
    /** The customer typed. */
    type(text: string) {
      const query = text.trim();
      if (query === asked) return;
      stop();
      asked = query;
      // The places of an earlier text would drop what was typed since.
      onResults(null);
      const length = [...query].length;
      if (length < SEARCH_MIN_LENGTH || length > SEARCH_MAX_LENGTH) return;
      timer = setTimeout(() => void ask(query), SEARCH_DELAY_MS);
    },
    /** The field was filled another way (a pick, a saved address, a pickup point). */
    fill(text: string) {
      stop();
      asked = text.trim();
      onResults(null);
    },
    stop,
  };
}
