"use client";

import { useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { samePin } from "@fastgo/domain";
import type { AddressDraft } from "@/lib/order/draft";

/** What a saved address or recipient can fill on W11 and W12. */
export type FillValues = {
  address: AddressDraft;
  landmark: string;
  name?: string;
  phone?: string;
  smsLanguage?: string;
};

/** How the step writes each of them. */
export type FillWriters = {
  [K in keyof FillValues]: (value: NonNullable<FillValues[K]>) => void;
};

/** The fields filled one by one: their inputs carry these names. */
const OWN = ["name", "phone", "smsLanguage"] as const;

const sameAddress = (a: AddressDraft, b: AddressDraft) =>
  a.text === b.text &&
  a.zoneId === b.zoneId &&
  a.confirmed === b.confirmed &&
  samePin(a.pin, b.pin);

/**
 * The picks of a step that fill it once something has answered (saved address, saved recipient,
 * pickup point; CMD-02, PRO-03). A later pick wins, and a pick still waiting when the step goes
 * fills nothing. A pick is the person's own act: it replaces what was there when it was made, never
 * what they changed or typed since.
 */
export function useSavedFill({
  read,
  inAddress,
}: {
  /** The form's values now. */
  read: () => FillValues;
  /** Whether an element is the address or one of its controls. */
  inAddress: (element: Element) => boolean;
}) {
  const picks = useRef(0);
  const waiting = useRef(false);
  /** The controls typed in since the pick. */
  const typed = useRef(new Set<EventTarget>());

  useEffect(() => {
    const note = (event: Event) => {
      if (waiting.current && event.target) typed.current.add(event.target);
    };
    document.addEventListener("input", note, true);
    return () => {
      document.removeEventListener("input", note, true);
      picks.current += 1;
    };
  }, []);

  /** A new pick: the earlier ones fill nothing. Says afterwards whether it is still the latest. */
  function begin() {
    const run = ++picks.current;
    waiting.current = false;
    typed.current.clear();
    return () => run === picks.current;
  }

  return {
    begin,
    /** A pick is waiting: nothing that fills by itself may take its place. */
    busy: () => waiting.current,
    /** Fill the step from `saved` once its address is ready. */
    fill(address: Promise<AddressDraft>, saved: Omit<FillValues, "address">, write: FillWriters) {
      const latest = begin();
      waiting.current = true;
      const before = read();
      void address.then((next) => {
        if (!latest()) return;
        waiting.current = false;
        const now = read();
        const at = document.activeElement;
        const here = at && typed.current.has(at) ? at : null;
        const name = here?.getAttribute("name");
        // In one step with the look above: nobody types between the two.
        flushSync(() => {
          if (
            sameAddress(now.address, before.address) &&
            now.landmark === before.landmark &&
            name !== "landmark" &&
            !(here && inAddress(here))
          ) {
            write.address(next);
            write.landmark?.(saved.landmark);
          }
          for (const field of OWN) {
            const value = saved[field];
            if (value !== undefined && now[field] === before[field] && name !== field)
              write[field]?.(value);
          }
        });
      });
    },
  };
}
