import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert } from "@fastgo/ui";

/** The objects GOFAST does not carry (FE-03): its own text, or the placeholder while not set. */
export function ForbiddenNotice({ objects }: { objects: Record<Locale, string> | null }) {
  const t = useTranslations("services");
  const p = useTranslations("placeholders");
  const locale = useLocale() as Locale;
  const text = objects?.[locale].trim();

  return (
    <Alert tone="warning">
      {text ? (
        <>
          <b className="block">{t("forbiddenLabel")}</b>
          <span className="block break-words whitespace-pre-line">{text}</span>
          <span className="mt-2 block">{t("forbiddenNote")}</span>
        </>
      ) : (
        <>
          <b>{t("forbiddenLabel")}</b> {p("list")}. {t("forbiddenNote")}
        </>
      )}
    </Alert>
  );
}
