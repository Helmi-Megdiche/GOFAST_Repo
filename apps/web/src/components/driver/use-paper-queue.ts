"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import type { DriverApplicationPort } from "@/lib/data/ports";
import { createPaperQueue } from "@/lib/driver/paper-queue";
import { needsShrink, shrinkPhoto } from "@/lib/driver/shrink-photo";

/**
 * The papers of W08 for the form: lib/driver/paper-queue.ts. Emptied, and its previews revoked, when
 * the form goes away. What a cut stopped is sent again when the connection comes back.
 */
export function usePaperQueue(port: DriverApplicationPort, onExpired: () => void) {
  const [queue] = useState(() =>
    createPaperQueue({
      upload: (token, kind, file) => port.upload(token, kind, file),
      previewOf: (file) => (file.type.startsWith("image/") ? URL.createObjectURL(file) : null),
      revoke: (url) => URL.revokeObjectURL(url),
      needsPreparing: needsShrink,
      prepare: shrinkPhoto,
      onExpired: () => {},
    }),
  );
  useEffect(() => {
    queue.configure({
      upload: (token, kind, file) => port.upload(token, kind, file),
      onExpired,
    });
  });
  const papers = useSyncExternalStore(queue.subscribe, queue.papers, queue.papers);
  useEffect(() => {
    const online = () => queue.retryUnavailable();
    window.addEventListener("online", online);
    return () => {
      window.removeEventListener("online", online);
      queue.clear();
    };
  }, [queue]);
  return { queue, papers };
}
