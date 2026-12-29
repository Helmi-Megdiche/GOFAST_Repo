"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Icon } from "@fastgo/ui";
import { usePathname, useRouter } from "@/i18n/navigation";
import { sharedAuthPort } from "@/lib/data";

/**
 * Ends the session (and the order draft, see signOut) and goes to the sign-in page. When the server did
 * not end it (R101, RV-31), the person stays here, is told so, and may press again.
 * `inHeader`: the icon alone, the account's pages need the room (WD1).
 */
export function SignOutButton({ inHeader = false }: { inHeader?: boolean }) {
  const t = useTranslations("account");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // The header stays from page to page, an old message does not.
  const pathname = usePathname();
  const [page, setPage] = useState(pathname);
  if (page !== pathname) {
    setPage(pathname);
    setFailed(false);
  }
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
    <div className="relative flex flex-col items-start gap-2">
      {/* aria-disabled, not disabled: the focus stays on the button. */}
      <Button
        variant={inHeader ? "inverse" : "ghost"}
        size={inHeader ? "sm" : undefined}
        className={inHeader ? "size-11 px-0" : undefined}
        aria-label={inHeader ? t("signOut") : undefined}
        title={inHeader ? t("signOut") : undefined}
        aria-disabled={busy || undefined}
        onClick={() => void signOut()}
      >
        {inHeader ? <Icon name="logout" /> : t("signOut")}
      </Button>
      {failed ? (
        <div className={inHeader ? "absolute end-0 top-full z-40 mt-3 w-80" : undefined}>
          <Alert tone="error">{t("signOutFailed")}</Alert>
        </div>
      ) : null}
    </div>
  );
}
