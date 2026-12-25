"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Container, Icon, Logo } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { offerOptOutPort } from "@/lib/data";
import type { OfferOptOutResult } from "@/lib/data/ports";

/**
 * BO-18 (YB1): "stop the offers". Opening the page does nothing, because mail scanners open links: only the button sends.
 * The call is idempotent, so trying again after a cut is safe.
 */
export function StopOffers({ token }: { token: string }) {
  const t = useTranslations("offerOptOut");
  const [result, setResult] = useState<OfferOptOutResult | null>(null);
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const final = result === "done" || result === "unknown";
  useEffect(() => {
    // The button is gone: the focus goes to what replaced it.
    if (final) heading.current?.focus();
  }, [final]);

  async function stop() {
    if (busy) return;
    setBusy(true);
    setResult(null);
    setResult(await offerOptOutPort().stop(token));
    setBusy(false);
  }

  const profile = (
    <Link href="/compte/profil" className="self-center font-semibold text-orange-dark underline">
      {t("profile")}
    </Link>
  );
  return (
    <Container className="flex flex-col items-center gap-6 py-10">
      <Logo className="h-[30px]" />
      {/* The width is set here: the Container keeps its own. */}
      <Card className="flex w-full max-w-[480px] flex-col gap-4 text-center">
        <span
          className={`mx-auto flex size-14 items-center justify-center rounded-full ${
            result === "done" ? "bg-success-light text-alert-success" : "bg-orange-light"
          }`}
        >
          <Icon name={result === "done" ? "ok" : "bell"} size="lg" />
        </span>
        <h1 ref={heading} tabIndex={-1} className="font-display text-2xl leading-tight font-bold">
          {t(result === "done" ? "doneTitle" : result === "unknown" ? "unknownTitle" : "title")}
        </h1>
        {result === "done" ? (
          <>
            <p role="status">{t("doneText")}</p>
            <p className="text-sm text-muted">{t("again")}</p>
            {profile}
          </>
        ) : result === "unknown" ? (
          <>
            <p role="status">{t("unknownText")}</p>
            {profile}
          </>
        ) : (
          <>
            <p>{t("text")}</p>
            <p className="text-sm text-muted">{t("orders")}</p>
            {result === "wait" ? <Alert tone="warning">{t("wait")}</Alert> : null}
            {result === "unavailable" ? <Alert tone="error">{t("unavailable")}</Alert> : null}
            <Button fullWidth onClick={() => void stop()} disabled={busy} aria-busy={busy}>
              {busy ? t("sending") : result === "unavailable" ? t("retry") : t("button")}
            </Button>
            <noscript>
              <p className="text-sm">{t("noscript")}</p>
            </noscript>
          </>
        )}
      </Card>
    </Container>
  );
}
