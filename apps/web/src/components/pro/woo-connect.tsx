"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, Card, Icon } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";

/** Built with the site (app/downloads), so a plain link: no language prefix. */
const PLUGIN_URL = "/downloads/apex-delivery-woocommerce.zip";

const KNOW = ["changes", "refused", "addresses", "currency"] as const;

/** A menu path or a status of WordPress: one run of text, in bold, that keeps its own direction. */
const path = (chunks: ReactNode) => <bdi className="font-semibold">{chunks}</bdi>;

/** A short Latin path: kept on one line, so that in Arabic its ">" is not split from its words. */
const wholePath = (chunks: ReactNode) => (
  <bdi className="font-semibold whitespace-nowrap">{chunks}</bdi>
);

/** PRO-08: the extension and the steps to install it. */
export function WooConnect() {
  const t = useTranslations("wooConnect");
  const keys = (chunks: ReactNode) => (
    <Link href="/pro/api" className="font-semibold text-orange-dark underline">
      {chunks}
    </Link>
  );
  const steps = [
    {
      id: "install",
      body: [t.rich("steps.install.text", { path }), t("steps.install.needs")],
    },
    { id: "key", body: [t.rich("steps.key.text", { keys }), t("steps.key.test")] },
    { id: "settings", body: [t.rich("steps.settings.text", { path: wholePath })] },
    { id: "orders", body: [t("steps.orders.text"), t("steps.orders.status")] },
  ] as const;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Button as="a" href={PLUGIN_URL} download className="self-start">
        <Icon name="dl" />
        {t("download")}
      </Button>
      <Card as="section" aria-labelledby="woo-steps" className="flex min-w-0 flex-col gap-4">
        <h2 id="woo-steps" className="text-h4">
          {t("stepsTitle")}
        </h2>
        <ol className="flex flex-col gap-5">
          {steps.map((step, index) => (
            <li key={step.id} className="flex items-start gap-4">
              {/* Decoration: the list already numbers its items. */}
              <span
                aria-hidden="true"
                className="flex size-9 shrink-0 items-center justify-center rounded-full bg-solid text-sm font-bold text-white"
              >
                {index + 1}
              </span>
              <div className="flex min-w-0 flex-col gap-1 break-words">
                <h3 className="font-semibold">{t(`steps.${step.id}.title`)}</h3>
                {step.body.map((line, i) => (
                  <p key={i} className="text-sm text-muted">
                    {line}
                  </p>
                ))}
              </div>
            </li>
          ))}
        </ol>
      </Card>
      <Card as="section" aria-labelledby="woo-know" className="flex min-w-0 flex-col gap-3">
        <h2 id="woo-know" className="text-h4">
          {t("knowTitle")}
        </h2>
        <ul className="flex list-disc flex-col gap-2 ps-5 text-sm">
          {KNOW.map((key) => (
            <li key={key}>{t(`know.${key}`)}</li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
