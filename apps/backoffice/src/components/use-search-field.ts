"use client";

import { useEffect, useRef, useState } from "react";
import { createDebounce } from "@/lib/debounce";

export const SEARCH_DEBOUNCE_MS = 300;
/** Somebody who never stops typing still sees results about this often. */
export const SEARCH_MAX_WAIT_MS = 2000;

/**
 * The text field of a search kept in the address. `write` puts the text in the address at each key, never later: a late write would
 * cancel a link pressed right after typing. Only the read waits for the typing to stop: ask the API for `settled`, not for `q`.
 */
export function useSearchField(q: string, write: (q: string) => void) {
  const [text, setText] = useState(q);
  const [written, setWritten] = useState(q);
  const [settled, setSettled] = useState(q);
  // The address changed from elsewhere (back, a link, a reset), not from the field: the field follows it.
  if (q !== written) {
    setText(q);
    setWritten(q);
    setSettled(q);
  }
  const latest = useRef(written);
  useEffect(() => {
    latest.current = written;
  });
  const debounce = useRef<ReturnType<typeof createDebounce> | null>(null);
  useEffect(() => {
    const d = createDebounce(
      () => setSettled(latest.current),
      SEARCH_DEBOUNCE_MS,
      SEARCH_MAX_WAIT_MS,
    );
    debounce.current = d;
    return () => d.cancel();
  }, []);
  return {
    text,
    settled,
    type: (typed: string) => {
      const next = typed.trim();
      setText(typed);
      debounce.current?.call();
      if (next === written) return;
      setWritten(next);
      write(next);
    },
    /** Another filter is picked: the read does not wait any more. */
    settle: () => {
      debounce.current?.cancel();
      setSettled(written);
    },
  };
}
