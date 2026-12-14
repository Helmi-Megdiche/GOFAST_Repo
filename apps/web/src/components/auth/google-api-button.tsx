"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { sharedAuthPort } from "@/lib/data";
import { clearGoogleNotice, googleNotice, startFlow } from "@/lib/auth/flow";
import { loadGis } from "@/lib/auth/gis";
import { afterSignInPath, withNext } from "@/lib/auth/next";
import { useGoogleMessage } from "./google-error";

/**
 * "Continuer avec Google" on the api (ESP-09, R103). Google's own button (Identity Services, ID token
 * through the popup, no redirect URI), in the language of the page. The script loads when this
 * shows. The token goes to POST /v1/sessions/google at once and is kept in memory only if a step
 * is missing: the phone of a new person (W22) or the code of a known e-mail (W20).
 */
export function GoogleApiButton({ next }: { next: string | null }) {
  const apiErrors = useTranslations("apiErrors");
  const g = useTranslations("auth.google");
  const unavailable = apiErrors("PROVIDER_UNAVAILABLE");
  const message = useGoogleMessage();
  const router = useRouter();
  const locale = useLocale() as Locale;
  const port = sharedAuthPort();
  const slot = useRef<HTMLDivElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const noticeRead = useRef<boolean | undefined>(undefined);
  const busy = useRef(false);
  const onCredential = useRef<(credential: string) => Promise<void>>(async () => undefined);

  const handle = async (credential: string) => {
    if (busy.current) return;
    busy.current = true;
    // A new attempt: the old messages go.
    setProblem(null);
    setExpired(false);
    clearGoogleNotice();
    try {
      const result = await port.googleSession({ credential, locale });
      if (result.status === "ok") {
        // R902: the page opens in the language saved on the account.
        router.push(afterSignInPath(next, result.session), { locale: result.locale });
        return;
      }
      if (result.status === "phoneRequired" || result.status === "linkCodeRequired") {
        const link = result.status === "linkCodeRequired";
        startFlow({ kind: "googleToken", credential, linkRequired: link, next: next ?? "" });
        router.push(withNext(link ? "/code" : "/google-telephone", next));
        return;
      }
      setProblem(message(result) ?? message({ status: "unavailable" }));
    } finally {
      busy.current = false;
    }
  };

  useEffect(() => {
    onCredential.current = handle;
  });

  useEffect(() => {
    // The token expired in the middle of a flow: this screen says to sign in with Google again.
    // Read once per mount (a ref survives a strict-mode replay).
    noticeRead.current ??= googleNotice() === "expired";
    if (noticeRead.current) setExpired(true);
    return clearGoogleNotice;
  }, []);

  const clientId = port.googleClientId;
  useEffect(() => {
    if (!clientId || !slot.current) return;
    const parent = slot.current;
    let cancelled = false;
    loadGis()
      .then((gis) => {
        if (cancelled) return;
        gis.initialize({
          client_id: clientId,
          ux_mode: "popup",
          cancel_on_tap_outside: false,
          callback: ({ credential }) => {
            if (credential) void onCredential.current(credential);
          },
        });
        parent.replaceChildren();
        gis.renderButton(parent, {
          type: "standard",
          theme: "outline",
          size: "large",
          text: "continue_with",
          shape: "rectangular",
          logo_alignment: "left",
          // Google allows 200 to 400 px; the page is 360 px wide at least.
          width: Math.min(400, Math.max(200, Math.floor(parent.clientWidth) || 320)),
          locale,
        });
      })
      .catch(() => {
        if (!cancelled) setProblem(unavailable);
      });
    return () => {
      cancelled = true;
    };
  }, [clientId, locale, unavailable]);

  if (!clientId) return null;
  return (
    <div className="flex flex-col gap-3">
      <div ref={slot} dir="ltr" className="flex min-h-11 w-full justify-center" />
      <div aria-live="polite">
        {expired ? <Alert tone="warning">{g("expired")}</Alert> : null}
        {problem ? <Alert tone="error">{problem}</Alert> : null}
      </div>
    </div>
  );
}
