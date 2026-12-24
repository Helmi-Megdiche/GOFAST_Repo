"use client";

import { useEffect, useRef, useState } from "react";
import { createDebounce } from "@/lib/debounce";

export const SEARCH_DEBOUNCE_MS = 300;
/** Somebody who never stops typing still sees results about this often. */
export const SEARCH_MAX_WAIT_MS = 2000;

/**
 * The text field of a search kept in the address. `write` puts the text in the address once the typing stops, and not at each key: Safari
 * breaks the page after about a hundred writes in a few seconds. A click does not wait: it writes the text first, because a write that comes
 * after a link was pressed would cancel it. The list is asked for `settled`, which moves only once the typing stops, so that a click on
 * a row does not find the list gone.
 */
export function useSearchField(q: string, write: (q: string) => void) {
  const [text, setText] = useState(q);
  const [written, setWritten] = useState(q);
  const [settled, setSettled] = useState(q);
  // The address changed from elsewhere (back, a link, a reset), not from the field: the field follows it.
  if (q !== written) {
    if (q !== text.trim()) setText(q); // a space typed at the end stays
    setWritten(q);
    setSettled(q);
  }
  const flush = () => {
    const next = text.trim();
    if (next === written) return;
    setWritten(next);
    write(next);
  };
  const latest = useRef({ text, flush });
  useEffect(() => {
    latest.current = { text, flush };
  });
  const debounce = useRef<ReturnType<typeof createDebounce> | null>(null);
  useEffect(() => {
    const d = createDebounce(
      () => {
        latest.current.flush();
        setSettled(latest.current.text.trim());
      },
      SEARCH_DEBOUNCE_MS,
      SEARCH_MAX_WAIT_MS,
    );
    debounce.current = d;
    // On the window and on the way down: before the link, the tab or the chip hears of it.
    const onClick = () => latest.current.flush();
    window.addEventListener("click", onClick, true);
    return () => {
      d.cancel();
      window.removeEventListener("click", onClick, true);
    };
  }, []);
  return {
    text,
    settled,
    type: (typed: string) => {
      setText(typed);
      debounce.current?.call();
    },
    /** Another filter is picked: the search does not wait any more. The text to write with that filter. */
    settle: (): string => {
      debounce.current?.cancel();
      const next = text.trim();
      setWritten(next);
      setSettled(next);
      return next;
    },
  };
}
