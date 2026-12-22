"use client";

import { useEffect } from "react";

/** A 403 on the read of one tab is "no access" for the whole page, so the tab tells the screen. */
export function useForbidden(answer: { status: string } | null, onForbidden: () => void) {
  const forbidden = answer?.status === "forbidden";
  useEffect(() => {
    if (forbidden) onForbidden();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forbidden]);
}
