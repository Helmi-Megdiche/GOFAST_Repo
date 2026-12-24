"use client";

import { useEffect, useRef, useState } from "react";
import type { AddressSuggestion } from "@/lib/data/ports";

/**
 * CMD-02: what a picked place does depends on whether the map is there (never a pin the customer
 * cannot see, R209). While PinMap has not said, the text is filled and the rest waits.
 */
export function useSuggestionPick(
  text: string,
  fill: (text: string) => void,
  place: (suggestion: AddressSuggestion, hasMap: boolean) => void,
) {
  const [hasMap, setHasMap] = useState<boolean>();
  const waiting = useRef<AddressSuggestion | null>(null);

  useEffect(() => {
    const suggestion = waiting.current;
    if (!suggestion || hasMap === undefined) return;
    waiting.current = null;
    // The text changed since: the pick is no longer what the field says.
    if (suggestion.text === text) place(suggestion, hasMap);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the map answers
  }, [hasMap]);

  return {
    hasMap,
    onMap: setHasMap,
    pick(suggestion: AddressSuggestion) {
      if (hasMap === undefined) {
        waiting.current = suggestion;
        fill(suggestion.text);
      } else place(suggestion, hasMap);
    },
    /** Another choice was made meanwhile. */
    forget() {
      waiting.current = null;
    },
  };
}
