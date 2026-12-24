"use client";

import { useEffect, useRef, useState } from "react";
import type { AddressSuggestion } from "@/lib/data/ports";

const WAIT_MS = 4_000;

/**
 * CMD-02: what a picked place does depends on whether the map is there (never a pin the customer
 * cannot see, R209). While PinMap has not said, `hold` fills the text and takes the earlier pin and
 * délégation away, so they never go with this place; after WAIT_MS the place counts as without a map.
 */
export function useSuggestionPick(
  text: string,
  hold: (text: string) => void,
  place: (suggestion: AddressSuggestion, hasMap: boolean) => void,
) {
  const [hasMap, setHasMap] = useState<boolean>();
  const waiting = useRef<AddressSuggestion | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef({ text, place });
  useEffect(() => {
    latest.current = { text, place };
  });
  useEffect(() => () => clearTimeout(timer.current), []);

  function settle(there: boolean) {
    const suggestion = waiting.current;
    waiting.current = null;
    clearTimeout(timer.current);
    // The text changed since: the pick is no longer what the field says.
    if (suggestion && suggestion.text === latest.current.text)
      latest.current.place(suggestion, there);
  }

  useEffect(() => {
    if (hasMap !== undefined) settle(hasMap);
  }, [hasMap]);

  return {
    hasMap,
    onMap: setHasMap,
    pick(suggestion: AddressSuggestion) {
      if (hasMap === undefined) {
        waiting.current = suggestion;
        hold(suggestion.text);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => settle(false), WAIT_MS);
      } else place(suggestion, hasMap);
    },
    /** Another choice was made meanwhile. */
    forget() {
      waiting.current = null;
    },
  };
}
