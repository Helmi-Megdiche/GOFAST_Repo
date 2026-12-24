"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Icon } from "@fastgo/ui";
import { createApiClient } from "@/lib/api/client";
import { retryAfter } from "@/lib/api/contact";
import "altcha/altcha.css";

/** The route of the API that makes a challenge (contract: getCaptchaChallenge). Same origin: Next forwards /v1. */
const CHALLENGE_URL = "/v1/captcha-challenges";

type WidgetElement = HTMLElement & {
  reset: (state?: string, error?: string | null) => void;
  customfetch?: (url: string, init?: RequestInit) => Promise<Response>;
};

type StateEvent = CustomEvent<{ state: string; payload?: string }>;

/**
 * Captcha of the contact form on the api (FE-06, GH-33): the self-hosted ALTCHA widget (npm `altcha`,
 * 2.3.x, the v1 SHA-256 protocol of the api's altcha-lib 1.4.x). Nothing comes from a third-party host:
 * the challenge is `GET /v1/captcha-challenges`, the proof of work runs in a worker bundled here, the
 * widget script and its style are loaded from this site only. `token` is the ALTCHA payload the form
 * sends as `altcha`; it is "" until the widget is verified, after a refusal (`token` set back to ""
 * by the form) and when the challenge expires.
 *
 * The widget is loaded on the client only, after hydration: with JavaScript off the form cannot be
 * sent anyway. Its text comes from the catalogs (`contact.captcha`), never from the widget's own languages.
 */
export function CaptchaAltcha({
  token,
  onToken,
  error,
}: {
  token: string;
  onToken: (token: string) => void;
  error?: string;
}) {
  const t = useTranslations("contact");
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  // A 429 on the challenge: undefined = none, null = no usable Retry-After, number = seconds.
  const [wait, setWait] = useState<number | null | undefined>(undefined);
  const widget = useRef<WidgetElement | null>(null);
  const onTokenRef = useRef(onToken);
  useEffect(() => {
    onTokenRef.current = onToken;
  });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // The MIT notice of this bundle is public/third-party-licenses.txt (the minifier drops comments).
      await import("altcha/external");
      // The proof of work runs in a worker served from this origin (script-src 'self' covers it).
      // Set after the import, which sets its own: the Android app's bundler cannot pack that one.
      globalThis.altchaCreateWorker = () => new Worker(new URL("altcha/worker", import.meta.url));
      if (!cancelled) setReady(true);
    })().catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const element = widget.current;
    if (!ready || !element) return;
    // The widget fetches its challenge through this: a 429 tells the person how long to wait.
    // It goes through the API client, so the Android app sends it natively to the API's origin.
    element.customfetch = async () => {
      const { data, error, response } = await createApiClient({ clearSessionOn401: false }).GET(
        "/v1/captcha-challenges",
      );
      if (response.status === 429) setWait(retryAfter(response));
      else if (response.ok) setWait(undefined);
      return new Response(JSON.stringify(data ?? error ?? null), {
        status: response.status,
        headers: response.headers,
      });
    };
    const onState = (event: Event) => {
      const { state, payload } = (event as StateEvent).detail;
      if (state === "verified" && payload) onTokenRef.current(payload);
      // Expired, error or back to unverified: the old answer is no longer good.
      else if (state !== "verifying") onTokenRef.current("");
    };
    element.addEventListener("statechange", onState);
    return () => element.removeEventListener("statechange", onState);
  }, [ready]);

  // The form took the answer back (a refusal spent it): ask the widget for a new challenge.
  const had = useRef(false);
  useEffect(() => {
    if (token !== "") had.current = true;
    else if (had.current) {
      had.current = false;
      widget.current?.reset();
    }
  }, [token]);

  const strings = JSON.stringify({
    label: t("form.captcha"),
    verifying: t("form.captchaChecking"),
    verified: t("captcha.verified"),
    error: t("captcha.error"),
    expired: t("captcha.expired"),
    waitAlert: t("form.captchaChecking"),
    footer: "",
    ariaLinkLabel: "",
  });
  const errorId = "captcha-error";
  const waitText =
    wait === undefined
      ? undefined
      : wait === null
        ? t("errors.waitSoon")
        : t("errors.wait", { minutes: Math.max(1, Math.ceil(wait / 60)) });
  const message = failed ? t("captcha.unavailable") : (waitText ?? error);

  return (
    <div className="rounded-md border border-line bg-fill-subtle p-3 [--altcha-border-width:0px] [--altcha-color-base:transparent] [--altcha-color-text:var(--color-ink)] [--altcha-color-border-focus:var(--color-ink)] [--altcha-color-error-text:var(--color-danger)] [--altcha-max-width:100%]">
      <div
        role="group"
        data-licence="/third-party-licenses.txt"
        aria-label={t("captcha.group")}
        aria-describedby={message ? errorId : undefined}
      >
        {ready ? (
          <altcha-widget
            ref={widget}
            challengeurl={CHALLENGE_URL}
            strings={strings}
            hidefooter
            hidelogo
            workers={2}
          />
        ) : failed ? null : (
          <p className="text-sm text-muted">{t("form.captchaChecking")}</p>
        )}
      </div>
      {message ? (
        <p
          id={errorId}
          className="mt-1.5 flex items-center gap-1.5 text-2xs font-medium text-danger"
        >
          <Icon name="warn" size="sm" />
          <span>{message}</span>
        </p>
      ) : null}
    </div>
  );
}
