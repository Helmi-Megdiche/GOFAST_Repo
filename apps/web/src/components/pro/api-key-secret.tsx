"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input } from "@fastgo/ui";
import type { CreatedApiKey } from "@/lib/data/api-keys";

/**
 * The one showing of a new key (PRO-07). The key is a prop held in React state by the parent and
 * written nowhere else. Closing or reloading the tab, following a link or going back asks first, so it is not
 * lost by accident.
 */
export function ApiKeySecret({ created, onDone }: { created: CreatedApiKey; onDone: () => void }) {
  const t = useTranslations("apiKeys.secret");
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => headingRef.current?.focus(), []);
  useEffect(() => {
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, []);

  // A link of the app changes page without unloading the tab, so it asks too. Next's <Link> does
  // not follow a click whose default was prevented.
  useEffect(() => {
    const ask = (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element).closest?.("a[href]");
      const href = link?.getAttribute("href");
      if (!href || href.startsWith("#") || link?.getAttribute("target") === "_blank") return;
      if (window.confirm(t("leave"))) return;
      // Stopped too: the language links also save the language in their own handler.
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("click", ask, true);
    return () => window.removeEventListener("click", ask, true);
  }, [t]);

  // Going back changes page inside the app with no unload and no click. A second history entry of this same page, marked, takes the
  // first step back, so the question comes while the key is still shown. It stays after "Done": one step back then does nothing. A
  // jump of several pages back at once is not caught.
  const guarded = useRef(false);
  useEffect(() => {
    const guard = () =>
      window.history.pushState(
        { ...window.history.state, keyShown: true },
        "",
        window.location.href,
      );
    if (!guarded.current) {
      guarded.current = true;
      guard();
    }
    const ask = (event: PopStateEvent) => {
      // A link inside the page (the skip link) and the way back from it fire this too, and leave nothing.
      if (window.location.hash !== "" || event.state?.keyShown) return;
      if (window.confirm(t("leave"))) {
        window.removeEventListener("popstate", ask);
        window.history.back();
      } else guard();
    };
    window.addEventListener("popstate", ask);
    return () => window.removeEventListener("popstate", ask);
  }, [t]);

  async function onCopy() {
    setCopy("idle");
    try {
      await navigator.clipboard.writeText(created.secret);
      setCopy("copied");
    } catch {
      // No clipboard (an insecure address, a refused permission): the person copies by hand.
      inputRef.current?.select();
      setCopy("failed");
    }
  }

  return (
    <Card
      as="section"
      tone="orange"
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-3"
    >
      <h2
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
        className="text-h4 break-words outline-none"
      >
        {t.rich("title", { name: () => <bdi>{created.key.name}</bdi> })}
      </h2>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <Field label={t("label")} className="flex-1">
          <Input
            ref={inputRef}
            readOnly
            dir="ltr"
            value={created.secret}
            autoComplete="off"
            spellCheck={false}
            className="text-code"
            onFocus={(event) => event.target.select()}
          />
        </Field>
        <Button variant="secondary" onClick={onCopy}>
          {t("copy")}
        </Button>
      </div>
      <p role="status" className="text-sm font-medium">
        {copy === "copied" ? t("copied") : copy === "failed" ? t("copyFailed") : null}
      </p>
      <Alert tone="warning">{t("warning")}</Alert>
      <Button className="self-start" onClick={onDone}>
        {t("done")}
      </Button>
    </Card>
  );
}
