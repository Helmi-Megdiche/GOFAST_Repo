"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button } from "@fastgo/ui";
import { waitText } from "@/lib/auth/wait";

/** The account call did not answer (or asked to wait): the verified code is kept, the person retries. */
export function SignUpRetry({
  wait,
  onRetry,
}: {
  wait: number | null;
  onRetry: () => Promise<ReactNode | void>;
}) {
  const n = useTranslations("auth.notices");
  const [replaced, setReplaced] = useState<ReactNode | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (wait == null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [wait]);
  if (replaced) return <>{replaced}</>;
  const waiting = wait != null && wait > now;
  return (
    <div className="flex flex-col gap-3" aria-live="polite">
      <Alert tone="error">{waiting ? waitText(wait - now, n) : n("unavailable")}</Alert>
      <Button
        aria-disabled={busy || waiting || undefined}
        onClick={() => {
          if (busy || waiting) return;
          setBusy(true);
          void onRetry()
            .then((node) => {
              if (node) setReplaced(node);
            })
            .finally(() => setBusy(false));
        }}
      >
        {n("retry")}
      </Button>
    </div>
  );
}
