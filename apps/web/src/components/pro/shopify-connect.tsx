"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, Card } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";

const STEPS = ["install", "key", "settings", "orders"] as const;
const KNOW = ["changes", "refused", "addresses", "currency"] as const;

/** PRO-08: the app in Shopify's store and the steps to set it up. */
export function ShopifyConnect({ appUrl }: { appUrl: string }) {
  const t = useTranslations("shopifyConnect");
  const keys = (chunks: ReactNode) => (
    <Link href="/pro/api" className="font-semibold text-orange-dark underline">
      {chunks}
    </Link>
  );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Button as="a" href={appUrl} target="_blank" rel="noopener" className="self-start">
        {t("open")}
      </Button>
      <Card as="section" aria-labelledby="shopify-steps" className="flex min-w-0 flex-col gap-4">
        <h2 id="shopify-steps" className="text-h4">
          {t("stepsTitle")}
        </h2>
        <ol className="flex flex-col gap-5">
          {STEPS.map((id, index) => (
            <li key={id} className="flex items-start gap-4">
              {/* Decoration: the list already numbers its items. */}
              <span
                aria-hidden="true"
                className="flex size-9 shrink-0 items-center justify-center rounded-full bg-solid text-sm font-bold text-white"
              >
                {index + 1}
              </span>
              <div className="flex min-w-0 flex-col gap-1 break-words">
                <h3 className="font-semibold">{t(`steps.${id}.title`)}</h3>
                <p className="text-sm text-muted">{t.rich(`steps.${id}.text`, { keys })}</p>
              </div>
            </li>
          ))}
        </ol>
      </Card>
      <Card as="section" aria-labelledby="shopify-know" className="flex min-w-0 flex-col gap-3">
        <h2 id="shopify-know" className="text-h4">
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
