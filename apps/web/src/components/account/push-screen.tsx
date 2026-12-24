"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Icon } from "@fastgo/ui";
import { Link, useRouter } from "@/i18n/navigation";
import { pushPort } from "@/lib/data";
import { isIndividual, sessionEpoch } from "@/lib/data/session";
import { useSession } from "@/lib/data/use-session";
import {
  disablePush,
  enablePush,
  postponePush,
  pushBrowser,
  readPushState,
  type PushState,
} from "@/lib/pwa/push";
import { RequireSession } from "./require-session";
import { useLoader } from "./use-loader";
import { useSignInRedirect } from "./use-sign-in-redirect";

const never = () => () => {};
const isIphone = () => "standalone" in navigator;

/** IP02 (FE-13, #177): turn the notifications of this phone on or off. The SMS note always shows. */
export function PushScreen() {
  const t = useTranslations("push");
  const session = useSession();
  // Safari alone has navigator.standalone. The server says "phone".
  const iphone = useSyncExternalStore(never, isIphone, () => false);
  return (
    <div className="flex w-full max-w-md flex-col gap-4">
      <span className="flex size-16 items-center justify-center rounded-full bg-orange-light text-orange-dark">
        <Icon name="bell" size="xl" />
      </span>
      <h1 className="text-d2">{t(iphone ? "titleIphone" : "titlePhone")}</h1>
      <p className="text-muted">{t("text")}</p>
      <Alert>{t("smsNote")}</Alert>
      {/* The route is for individuals: a company is told so instead of being sent to /pro. */}
      {session?.kind === "merchant" ? (
        <>
          <p role="status">{t("unavailable")}</p>
          <Button as={Link} href="/pro" variant="secondary" fullWidth>
            {t("back")}
          </Button>
        </>
      ) : (
        <RequireSession kind="customer">
          <PushPanel />
        </RequireSession>
      )}
    </div>
  );
}

function PushPanel() {
  const t = useTranslations("push");
  const error = useTranslations("account.home.error");
  const router = useRouter();
  const signInAgain = useSignInRedirect();
  const { state, reload } = useLoader(
    (session) => readPushState(pushBrowser(window), pushPort(), isIndividual(session)),
    "push",
  );
  const [changed, setChanged] = useState<PushState | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const status = useRef<HTMLDivElement>(null);
  const view = changed ?? (state.status === "ready" ? state.data : null);

  // Blocked takes the buttons away: the focus goes to what says why.
  const blocked = changed?.kind === "blocked";
  useEffect(() => {
    if (blocked) status.current?.focus();
  }, [blocked]);

  async function toggle() {
    if (running.current || (view?.kind !== "idle" && view?.kind !== "on")) return;
    running.current = true;
    setBusy(true);
    setFailed(false);
    const { kind, publicKey } = view;
    const epoch = sessionEpoch();
    try {
      // Nothing may be awaited before enablePush: the permission prompt needs the click.
      const result =
        kind === "on"
          ? await disablePush(pushBrowser(window), pushPort())
          : await enablePush(
              pushBrowser(window),
              pushPort(),
              publicKey,
              () => sessionEpoch() === epoch,
            );
      if (result === "failed") setFailed(true);
      else if (result === "blocked") setChanged({ kind: result });
      else setChanged({ kind: result, publicKey });
    } catch (e) {
      if (!signInAgain(e)) setFailed(true);
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  function later() {
    postponePush();
    router.push("/compte");
  }

  const message =
    state.status === "loading" ? t("loading") : view && view.kind !== "idle" ? t(view.kind) : null;
  const toggles = view?.kind === "idle" || view?.kind === "on";

  return (
    <div className="flex flex-col gap-3">
      <div role="status" ref={status} tabIndex={-1} aria-busy={state.status === "loading"}>
        {message ? <p>{message}</p> : null}
      </div>
      {failed || state.status === "error" ? <Alert tone="error">{t("failed")}</Alert> : null}
      {state.status === "error" ? (
        <Button onClick={reload} fullWidth>
          {error("retry")}
        </Button>
      ) : null}
      {view?.kind === "notInstalled" ? (
        <Button as={Link} href="/installer" fullWidth>
          {t("install")}
        </Button>
      ) : null}
      {toggles ? (
        // One button for both ways, so the focus stays on it.
        <Button
          variant={view.kind === "on" ? "secondary" : "primary"}
          aria-disabled={busy}
          onClick={() => void toggle()}
          size="lg"
          fullWidth
        >
          {t(view.kind === "on" ? "disable" : "enable")}
        </Button>
      ) : null}
      {view?.kind === "idle" ? (
        <Button variant="secondary" size="lg" fullWidth onClick={later}>
          {t("later")}
        </Button>
      ) : (
        <Button as={Link} href="/compte" variant="secondary" size="lg" fullWidth>
          {t("back")}
        </Button>
      )}
    </div>
  );
}
