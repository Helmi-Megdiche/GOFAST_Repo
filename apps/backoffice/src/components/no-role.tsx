"use client";

import { useCallback, useEffect } from "react";
import { useTranslations } from "next-intl";
import { Button, Card } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { guardDecision } from "@/lib/guard";
import { pathOf } from "@/lib/nav";
import { Busy, SignOutFailed, Unavailable } from "./guard-pages";
import { useSession } from "./session";

/** /sans-role: a staff account that has no back-office role yet (cahier p.49: it sees nothing). Only a message and sign-out. */
export function NoRole() {
  const t = useTranslations("backoffice");
  const router = useRouter();
  const { state, reload, signOut, signOutFailed } = useSession();
  const leaveRefused = useCallback(
    () =>
      signOut().then((done) => {
        if (done) router.replace({ pathname: "/connexion", query: { refused: "1" } });
      }),
    [router, signOut],
  );
  const decision = state.phase === "ready" ? guardDecision(state.me, { kind: "landing" }) : null;
  const action = decision?.action;
  const landing = decision?.action === "landing" ? decision.slug : null;
  const hr = state.phase === "ready" && state.me?.role === "hr";

  useEffect(() => {
    if (action === "signIn") router.replace("/connexion");
    else if (action === "refuse") void leaveRefused();
    else if (landing) router.replace(pathOf(landing)); // a role was given since: go to its page
  }, [action, landing, leaveRefused, router]);

  if (state.phase === "error") return <Unavailable onRetry={reload} />;
  if (action === "refuse" && signOutFailed)
    return <Unavailable onRetry={() => void leaveRefused()} />;
  if (action !== "noRole") return <Busy />;
  return (
    <Card className="mx-auto flex w-full max-w-[480px] flex-col gap-4 p-6 sm:p-8">
      {/* ADM7: hr has a role, its screens come later. */}
      <h1 className="text-d3">{t(hr ? "noRole.hrTitle" : "noRole.title")}</h1>
      <p>{t(hr ? "noRole.hrText" : "noRole.text")}</p>
      {signOutFailed ? <SignOutFailed /> : null}
      <Button
        variant="secondary"
        onClick={() => {
          void signOut().then((done) => {
            if (done) router.replace("/connexion");
          });
        }}
      >
        {t("shell.signOut")}
      </Button>
    </Card>
  );
}
