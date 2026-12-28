"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { sharedAuthPort } from "@/lib/data";

/**
 * Ends the session (and the order draft, see signOut) and goes to the sign-in page. When the server did
 * not end it (R101, RV-31), the person stays here, is told so, and may press again.
 */
export function SignOutButton() {
  const t = useTranslations("account");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const running = useRef(false);

  async function signOut() {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailed(false);
    const { ok } = await sharedAuthPort().signOut();
    if (ok) return router.push("/connexion");
    running.current = false;
    setBusy(false);
    setFailed(true);
  }

  return (
    <div className="flex flex-col items-start gap-2">
      {/* aria-disabled, not disabled: the focus stays on the button. */}
      <Button variant="ghost" aria-disabled={busy || undefined} onClick={() => void signOut()}>
        {t("signOut")}
      </Button>
      {failed ? <Alert tone="error">{t("signOutFailed")}</Alert> : null}
    </div>
  );
}
