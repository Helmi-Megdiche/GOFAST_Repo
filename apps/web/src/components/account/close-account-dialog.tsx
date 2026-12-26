"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog } from "@fastgo/ui";
import { Link, useRouter } from "@/i18n/navigation";
import { profilePort } from "@/lib/data";
import type { CloseBlocker } from "@/lib/data/ports";
import type { Session } from "@/lib/data/session";
import { closeBlockerLink, closeBlockerText } from "./close-blocker-link";

/**
 * R105, T37: closing an individual's account. The dialog reads what blocks the closing when it
 * opens; with a reason it shows the reason, a link to the screen that lifts it, and no close
 * button. Otherwise it says the identity is erased and the invoices are kept (no retention period:
 * D9). The server decides again at confirm time, so a page that went stale shows the new reason.
 * On the api (GH-160) there is no reason to read at open: DELETE /v1/me answers at confirm time. The
 * call is made once per click and never repeated by itself: a second DELETE answers 401, and after a
 * 204 the confirm stays locked until the page changes.
 */
export function CloseAccountDialog({
  session,
  open,
  onClose,
  onClosed,
}: {
  session: Session;
  open: boolean;
  onClose: () => void;
  /** After a 204, instead of going to the public home page (the app, APP-06). May run after unmount. */
  onClosed?: () => void;
}) {
  const t = useTranslations("profile.close");
  const tErrors = useTranslations("apiErrors");
  const router = useRouter();
  // The reason is read each time the dialog opens, so it is never older than the click.
  const [seen, setSeen] = useState<{ open: boolean; blocker: CloseBlocker | null }>({
    open: false,
    blocker: null,
  });
  const [problem, setProblem] = useState<"network" | "forbidden" | "unknown" | null>(null);
  const [busy, setBusy] = useState(false);
  // A ref, not the state: a double click reaches confirm twice before React renders `busy`. It stays
  // true after a 204 (the account is closed; a second DELETE would only answer 401).
  const sending = useRef(false);

  if (open !== seen.open) {
    const found = open ? profilePort().closeBlocker(session) : null;
    setSeen({ open, blocker: found === "notAllowed" ? null : found });
    setProblem(null);
  }
  const blocker = seen.blocker;

  async function confirm() {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setProblem(null);
    let closed = false;
    try {
      const result = await profilePort().closeAccount(session);
      if (result.status === "closed") {
        closed = true;
        // The session ended with the account: go to the public home page.
        if (onClosed) onClosed();
        else router.push("/");
        return;
      }
      if (result.status === "refused") setSeen({ open: true, blocker: result.reason });
      // The api says this session may not close an account: it stays signed in, with the reason.
      if (result.status === "forbidden") setProblem("forbidden");
      // No readable answer and the check failed too: say so, and let the person check by signing in.
      if (result.status === "unknown") setProblem("unknown");
      // Another tab closed the account first, or the session was already gone (api 401): nothing
      // left to confirm, go to sign-in. Never says "closed": only a 204 does.
      if (result.status === "notAllowed" || result.status === "signedOut") {
        onClose();
        router.push("/connexion");
      }
    } catch {
      // A network cut or a server error, and GET /v1/me shows the account exists: nothing was cleared.
      setProblem("network");
    } finally {
      if (!closed) sending.current = false;
      setBusy(false);
    }
  }

  if (blocker) {
    const link = closeBlockerLink(blocker, session.kind);
    return (
      <Dialog
        open={open}
        onClose={onClose}
        title={t("refused.title")}
        actions={
          <Button type="submit" autoFocus>
            {t("refused.dismiss")}
          </Button>
        }
      >
        <div className="flex flex-col items-start gap-3">
          <p>{t(closeBlockerText(blocker, session.kind))}</p>
          <Link href={link.href} className="font-semibold text-orange-dark underline">
            {t(link.label)}
          </Link>
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("title")}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus>
            {t("keep")}
          </Button>
          {/* A button of the dialog's form would close it: the confirm runs first and keeps the dialog open on a refusal. */}
          <Button
            type="button"
            variant="danger"
            aria-disabled={busy || undefined}
            onClick={() => void confirm()}
          >
            {t("confirm")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p>{t("text")}</p>
        {problem === "network" ? <Alert tone="error">{t("network")}</Alert> : null}
        {problem === "unknown" ? <Alert tone="error">{t("unknown")}</Alert> : null}
        {problem === "forbidden" ? <Alert tone="error">{tErrors("ACCESS_DENIED")}</Alert> : null}
      </div>
    </Dialog>
  );
}
