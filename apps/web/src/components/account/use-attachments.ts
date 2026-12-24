"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLocale } from "next-intl";
import { createAttachmentQueue } from "@/lib/account/attachment-queue";
import { AuthRequiredError } from "@/lib/api/errors";
import { leaveForSignInOnce } from "@/lib/api/unauthorized";
import { claimsPort } from "@/lib/data";
import type { Session } from "@/lib/data/session";

/**
 * The files of one claim message (ESP-06): the queue of lib/account/attachment-queue.ts for a form.
 * Emptied, and its previews revoked, when the form goes away.
 */
export function useAttachments(session: Session | null | undefined) {
  const locale = useLocale();
  const [queue] = useState(() =>
    createAttachmentQueue({
      upload: async () => ({ status: "unavailable" }),
      mintKey: () => crypto.randomUUID(),
      previewOf: (file) => (file.type.startsWith("image/") ? URL.createObjectURL(file) : null),
      revoke: (url) => URL.revokeObjectURL(url),
      onError: () => {},
    }),
  );
  // A file is only picked after the form has rendered, so these are in place before any upload.
  useEffect(() => {
    queue.configure({
      upload: async (file, key) =>
        session
          ? claimsPort().uploadAttachment(session, file, key)
          : { status: "unavailable" as const },
      // 401: the session is gone, so the person signs in again and comes back here.
      onError: (error) => {
        if (error instanceof AuthRequiredError) {
          leaveForSignInOnce(locale, window.location.pathname + window.location.search);
        }
      },
    });
  });
  const rows = useSyncExternalStore(queue.subscribe, queue.rows, queue.rows);
  useEffect(() => () => queue.clear(), [queue]);
  /** Files were dropped by the last pick: said until the next change. */
  const [dropped, setDropped] = useState(false);
  /** Files still being prepared (the app shrinks a photo): a send waits for them. */
  const held = useRef(new Set<Promise<boolean>>());

  return {
    rows,
    dropped,
    add(files: File[]) {
      setDropped(queue.add(files).dropped > 0);
    },
    remove(localId: string) {
      setDropped(false);
      queue.remove(localId);
    },
    retry(localId: string) {
      setDropped(false);
      queue.retry(localId);
    },
    expire: queue.expire,
    /** `ready` resolves to false when the file could not be prepared: the send then stops. */
    hold(ready: Promise<boolean>) {
      held.current.add(ready);
      void ready.finally(() => held.current.delete(ready));
    },
    settle: () =>
      held.current.size === 0
        ? queue.settle()
        : Promise.all(held.current).then((all) => (all.includes(false) ? null : queue.settle())),
    clear: queue.clear,
  };
}

export type Attachments = ReturnType<typeof useAttachments>;
