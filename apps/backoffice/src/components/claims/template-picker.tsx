"use client";

import { useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button } from "@fastgo/ui";
import { fetchTemplates, templateBody } from "@/lib/claims";
import { Loading } from "../orders/read-states";
import { useRead } from "../orders/use-read";

/** The active templates; picking one gives its text in the customer's language. Nothing is sent. */
export function TemplatePicker({
  locale,
  onPick,
}: {
  locale: Locale;
  onPick: (body: string) => void;
}) {
  const t = useTranslations("backoffice.claims");
  const { answer } = useRead(fetchTemplates, "claim templates");
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status !== "ok") return <Alert tone="error">{t("composer.templatesError")}</Alert>;
  const active = answer.item.filter((template) => template.active);
  if (active.length === 0) return <p className="text-sm text-muted">{t("composer.noTemplates")}</p>;
  return (
    <ul className="flex flex-wrap gap-2">
      {active.map((template) => (
        <li key={template.id}>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => onPick(templateBody(template, locale))}
          >
            <bdi>{template.title}</bdi>
          </Button>
        </li>
      ))}
    </ul>
  );
}
