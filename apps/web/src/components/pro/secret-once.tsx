"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Card, Field, Input } from "@fastgo/ui";

/** The words of one kind of secret: an API key or a webhook signing secret. */
export type SecretTexts = {
  title: ReactNode;
  label: string;
  copy: string;
  copied: string;
  copyFailed: string;
  warning: string;
  done: string;
  /** Asked before the page is left with the secret on it. */
  leave: string;
};

/**
 * The one showing of a new secret (PRO-07). The secret is a prop held in React state by the parent
 * and written nowhere else. Closing or reloading the tab, following a link or going back asks first,
 * so it is not lost by accident.
 */
export function SecretOnce({
  secret,
  texts,
  onDone,
}: {
  secret: string;
  texts: SecretTexts;
  onDone: () => void;
}) {
  const { leave } = texts;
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
      if (window.confirm(leave)) return;
      // Stopped too: the language links also save the language in their own handler.
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("click", ask, true);
    return () => window.removeEventListener("click", ask, true);
  }, [leave]);

  // Going back changes page inside the app with no unload and no click. A second history entry of this same page, marked, takes the
  // first step back, so the question comes while the secret is still shown. It stays after "Done": one step back then does nothing. A
  // jump of several pages back at once is not caught.
  const guarded = useRef(false);
  useEffect(() => {
    const guard = () =>
      window.history.pushState(
        { ...window.history.state, secretShown: true },
        "",
        window.location.href,
      );
    if (!guarded.current) {
      guarded.current = true;
      guard();
    }
    const ask = (event: PopStateEvent) => {
      // A link inside the page (the skip link) and the way back from it fire this too, and leave nothing.
      if (window.location.hash !== "" || event.state?.secretShown) return;
      if (window.confirm(leave)) {
        window.removeEventListener("popstate", ask);
        window.history.back();
      } else guard();
    };
    window.addEventListener("popstate", ask);
    return () => window.removeEventListener("popstate", ask);
  }, [leave]);

  async function onCopy() {
    setCopy("idle");
    try {
      await navigator.clipboard.writeText(secret);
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
        {texts.title}
      </h2>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <Field label={texts.label} className="flex-1">
          <Input
            ref={inputRef}
            readOnly
            dir="ltr"
            value={secret}
            autoComplete="off"
            spellCheck={false}
            className="text-code"
            onFocus={(event) => event.target.select()}
          />
        </Field>
        <Button variant="secondary" onClick={onCopy}>
          {texts.copy}
        </Button>
      </div>
      <p role="status" className="text-sm font-medium">
        {copy === "copied" ? texts.copied : copy === "failed" ? texts.copyFailed : null}
      </p>
      <Alert tone="warning">{texts.warning}</Alert>
      <Button className="self-start" onClick={onDone}>
        {texts.done}
      </Button>
    </Card>
  );
}
