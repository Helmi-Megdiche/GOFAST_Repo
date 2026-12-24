"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { pushPort } from "@/lib/data";
import { isIndividual, sessionEpoch } from "@/lib/data/session";
import { useSession } from "@/lib/data/use-session";
import { isPushPostponed, pushBrowser, refreshPush, shouldInvite } from "@/lib/pwa/push";

/**
 * C01 part G in the installed app (IP02): invites to the notifications screen, and quietly posts an
 * existing subscription again. Decided after mount, so it never flashes; the column ends with it.
 */
export function PushInvite() {
  const t = useTranslations("push.invite");
  const session = useSession();
  const userId = session && isIndividual(session) ? session.userId : null;
  const [invitedUser, setInvitedUser] = useState<string | null>(null);

  useEffect(() => {
    if (!userId) return;
    let live = true;
    const browser = pushBrowser(window);
    const port = pushPort();
    const epoch = sessionEpoch();
    void refreshPush(browser, port, () => sessionEpoch() === epoch);
    void shouldInvite(browser, port, { individual: true, postponed: isPushPostponed() }).then(
      (invite) => {
        if (live && invite) setInvitedUser(userId);
      },
    );
    return () => {
      live = false;
    };
  }, [userId]);

  if (!userId || invitedUser !== userId) return null;
  return (
    <section data-slot="pushInvite" aria-label={t("title")}>
      <Card as="div" className="flex flex-col gap-1">
        <h3 className="text-h4">{t("title")}</h3>
        <p className="text-sm text-muted">{t("text")}</p>
        <Link href="/compte/notifications" className="py-1 text-sm font-semibold text-orange-dark">
          {t("link")}
        </Link>
      </Card>
    </section>
  );
}
