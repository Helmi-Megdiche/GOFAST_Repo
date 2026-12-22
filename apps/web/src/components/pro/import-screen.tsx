"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { ImportFlow } from "./import-flow";

export type ImportPhase = "form" | "report" | "done";

const TITLES = { form: "title", report: "reviewTitle", done: "doneTitle" } as const;

/** P02 then P03 (PRO-02): one page, because the file is only in memory and is sent twice. */
export function ImportScreen() {
  const t = useTranslations("merchantImport");
  const [phase, setPhase] = useState<ImportPhase>("form");
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef<ImportPhase>("form");
  useEffect(() => {
    // Not on the first load: only when the screen turns into another one.
    if (shown.current === phase) return;
    shown.current = phase;
    heading.current?.focus();
  }, [phase]);
  return (
    <>
      <h1 ref={heading} tabIndex={-1} className="text-d2 outline-none">
        {t(TITLES[phase])}
      </h1>
      <RequireSession kind="merchant">
        <ImportFlow phase={phase} setPhase={setPhase} />
      </RequireSession>
    </>
  );
}
