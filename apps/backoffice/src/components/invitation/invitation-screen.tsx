"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  acceptOutcome,
  openInvitation,
  tokenFromHash,
  type InvitationSetup,
} from "@/lib/invitation";
import { useSession } from "../session";
import { InvitationForm } from "./invitation-form";

export type Stop = { kind: "gone" | "unavailable" } | { kind: "wait"; seconds: number };
type View =
  | { kind: "loading" }
  | Stop
  | { kind: "form"; token: string; setup: InvitationSetup }
  | { kind: "done" };

export function InvitationScreen() {
  const t = useTranslations("backoffice.invitation");
  const { client } = useSession();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [round, setRound] = useState(0);
  const focus = useRef<HTMLDivElement>(null);
  // The skip link replaces the token in the address: a retry still needs it.
  const lastToken = useRef<string | null>(null);

  useEffect(() => {
    let live = true;
    const token = tokenFromHash(window.location.hash) ?? lastToken.current;
    lastToken.current = token;
    const open = token
      ? openInvitation(client, token)
      : Promise.resolve({ answer: { status: 404, headers: new Headers(), body: null } });
    void open.then((result) => {
      if (!live) return;
      const outcome = acceptOutcome(result.answer);
      if (outcome.kind === "ok" && token && "setup" in result && result.setup)
        setView({ kind: "form", token, setup: result.setup });
      else if (outcome.kind === "wait") setView({ kind: "wait", seconds: outcome.seconds });
      else setView({ kind: outcome.kind === "gone" ? "gone" : "unavailable" });
    });
    return () => {
      live = false;
    };
  }, [client, round]);

  // Another link opened in the same tab changes only the hash, so the page is not loaded again. The skip link (#main) is not a token.
  useEffect(() => {
    const again = () => {
      if (!tokenFromHash(window.location.hash)) return;
      setView({ kind: "loading" });
      setRound((n) => n + 1);
    };
    window.addEventListener("hashchange", again);
    return () => window.removeEventListener("hashchange", again);
  }, []);

  // The message or the done heading takes the focus; the form does not.
  useEffect(() => {
    if (view.kind !== "loading" && view.kind !== "form") focus.current?.focus();
  }, [view]);

  const done = useCallback(() => {
    // Only now: before the success the address keeps the token, so a reload still works.
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + window.location.search,
    );
    setView({ kind: "done" });
  }, []);
  const gone = useCallback(() => setView({ kind: "gone" }), []);

  const message = (children: ReactNode) => (
    <>
      <h1 className="text-d3">{t("title")}</h1>
      <div ref={focus} tabIndex={-1} className="flex flex-col gap-4 outline-none">
        {children}
      </div>
    </>
  );
  const signIn = (
    <Link href="/connexion" className="font-medium text-orange-dark underline">
      {t("signIn")}
    </Link>
  );

  switch (view.kind) {
    case "loading":
      return (
        <>
          <h1 className="text-d3">{t("title")}</h1>
          <p role="status" aria-busy="true" className="text-muted">
            {t("loading")}
          </p>
        </>
      );
    case "form":
      return <InvitationForm token={view.token} setup={view.setup} onDone={done} onGone={gone} />;
    case "done":
      return (
        <div ref={focus} tabIndex={-1} className="flex flex-col gap-4 outline-none">
          <h1 className="text-d3">{t("doneTitle")}</h1>
          <p>{t("doneText")}</p>
          {signIn}
        </div>
      );
    case "gone":
      return message(
        <>
          <Alert tone="error">{t("errors.gone")}</Alert>
          {signIn}
        </>,
      );
    default:
      return message(
        <>
          <Alert tone="error">
            {view.kind === "wait"
              ? t("errors.wait", { seconds: view.seconds })
              : t("errors.unavailable")}
          </Alert>
          <Button
            variant="secondary"
            onClick={() => {
              setView({ kind: "loading" });
              setRound((n) => n + 1);
            }}
          >
            {t("errors.retry")}
          </Button>
        </>,
      );
  }
}
