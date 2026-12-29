"use client";

import type { RefObject } from "react";
import { Alert, Ltr } from "@fastgo/ui";
import type { Notice } from "../use-dispatch";

/** What the notice says, in both layouts. */
export function NoticeAlert({ notice }: { notice: Notice | null }) {
  return notice ? (
    <Alert tone={notice.tone}>
      {notice.code ? (
        <Ltr mono className="block">
          {notice.code}
        </Ltr>
      ) : null}
      {notice.text}
    </Alert>
  ) : null;
}

/** The notice after an action. Always in the page, so that a screen reader hears what is put in it. */
export function NoticeSlot({
  noticeRef,
  notice,
}: {
  noticeRef: RefObject<HTMLDivElement | null>;
  notice: Notice | null;
}) {
  return (
    <div
      ref={noticeRef}
      tabIndex={-1}
      aria-live="polite"
      className="outline-offset-2 empty:-mt-3 focus-visible:outline-2"
    >
      <NoticeAlert notice={notice} />
    </div>
  );
}
