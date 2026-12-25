"use client";

import { useEffect, useRef } from "react";
import { createReceiptWatch } from "@/lib/data/receipt-watch";
import type { RecipientLinkResult, RecipientLinkView } from "@/lib/data/recipient-links";

/** LIV-08: see createReceiptWatch. */
export function useReceiptWatch(
  link: RecipientLinkView,
  actions: {
    read: () => Promise<RecipientLinkResult>;
    publish: (link: RecipientLinkView) => void;
    onDead: () => void;
  },
) {
  const latest = useRef(actions);
  const watch = useRef<ReturnType<typeof createReceiptWatch> | null>(null);
  useEffect(() => {
    latest.current = actions;
  });
  useEffect(() => {
    watch.current ??= createReceiptWatch({
      initial: link,
      read: () => latest.current.read(),
      publish: (next) => latest.current.publish(next),
      onDead: () => latest.current.onDead(),
      doc: document,
    });
    watch.current.see(link);
  }, [link]);
  useEffect(() => () => watch.current?.stop(), []);
}
