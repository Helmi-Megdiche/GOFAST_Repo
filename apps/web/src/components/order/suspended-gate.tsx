"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { orderAccountPort } from "@/lib/data";
import { getSession } from "@/lib/data/session";
import { loadDraft } from "@/lib/order/draft";
import { useAppChrome } from "./step-chrome";

/**
 * BO-10, BOR8: a suspended customer is told before the form, not only at "Valider". The form shows at
 * once and is replaced if the answer says so; the draft is left as it is. An order that was sent and
 * got no answer may exist, so its screen and its retry stay (R202). The server is what refuses.
 */
export function SuspendedGate({
  children,
  onSuspended,
}: {
  children: ReactNode;
  /** The app's header shows the step's title: it leaves it to the notice (APP-03). */
  onSuspended?: () => void;
}) {
  const [suspended, setSuspended] = useState<"customer" | "merchant" | null>(null);

  const told = useRef(onSuspended);
  useEffect(() => {
    let mounted = true;
    void orderAccountPort()
      .suspended()
      .then((yes) => {
        if (!mounted || !yes || loadDraft()?.pendingSubmit) return;
        setSuspended(getSession()?.kind === "merchant" ? "merchant" : "customer");
        told.current?.();
      });
    return () => {
      mounted = false;
    };
  }, []);

  return suspended ? <SuspendedNotice merchant={suspended === "merchant"} /> : children;
}

function SuspendedNotice({ merchant }: { merchant: boolean }) {
  const t = useTranslations("order.suspended");
  const app = useAppChrome();
  const home = useTranslations("notFound");
  const heading = useRef<HTMLHeadingElement>(null);
  // It takes the place of the form, maybe while the person is on it: a screen reader reads it from its title.
  useEffect(() => heading.current?.focus(), []);

  // The app has no contact page or order list yet, and its header leaves the title to this notice.
  if (app)
    return (
      <div className="flex flex-col gap-4">
        <h1 ref={heading} tabIndex={-1} className="text-xl font-semibold outline-none">
          {merchant ? t("companyTitle") : t("title")}
        </h1>
        <Alert tone="warning">{t("text")}</Alert>
        <Button as={Link} href="/" size="lg" fullWidth>
          {home("home")}
        </Button>
      </div>
    );

  return (
    <div className="flex flex-col gap-4">
      <h1 ref={heading} tabIndex={-1} className="text-d2 outline-none">
        {merchant ? t("companyTitle") : t("title")}
      </h1>
      <Card className="flex max-w-[720px] flex-col gap-4">
        <Alert tone="warning">{t("text")}</Alert>
        <div className="flex flex-wrap gap-3">
          <Button as={Link} href="/contact">
            {t("contact")}
          </Button>
          <Button
            as={Link}
            href={merchant ? "/pro/commandes" : "/compte/commandes"}
            variant="secondary"
          >
            {t("orders")}
          </Button>
        </div>
      </Card>
    </div>
  );
}
