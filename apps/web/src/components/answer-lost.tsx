"use client";

import { useTranslations } from "next-intl";
import { AnswerLostNotice } from "@fastgo/ui";

/** R202 GH-438: the app's one notice of a lost answer (lib/api/client.ts passes it on). */
export function AnswerLost() {
  const t = useTranslations("common.answerLost");
  return (
    <AnswerLostNotice title={t("title")} body={t("body")} reload={t("reload")} close={t("close")} />
  );
}
