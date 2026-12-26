"use client";

import { useLocale, useTranslations } from "next-intl";
import { ATTACHMENT_TYPES } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Icon } from "@fastgo/ui";
import { ltrNumber } from "./format";
import { fileSize } from "@/lib/claim-files";

/**
 * "PDF", "PNG": the format as its media type names it. A file the rule refuses (or one without a type) is named by its extension: its media
 * type can be a long word that breaks a narrow screen.
 */
const formatOf = (contentType: string, name: string): string =>
  (
    ((ATTACHMENT_TYPES as readonly string[]).includes(contentType)
      ? contentType.split("/").pop()
      : name.split(".").pop()?.slice(0, 8)) ?? ""
  ).toUpperCase();

export function FileIcon({ contentType }: { contentType: string }) {
  return (
    <Icon
      name={contentType.startsWith("image/") ? "cam" : "file"}
      className="shrink-0 text-muted"
    />
  );
}

/** "PDF · 1,2 Mo": one catalog key, the format and the number kept left-to-right (RV-13). The format alone when no size is known. */
export function FileMeta({
  name,
  contentType,
  bytes,
}: {
  name: string;
  contentType: string;
  bytes?: number;
}) {
  const t = useTranslations("backoffice.claims.files");
  const locale = useLocale() as Locale;
  if (bytes === undefined) return <bdi dir="ltr">{formatOf(contentType, name)}</bdi>;
  const { unit, value } = fileSize(bytes);
  const size =
    unit === "kb" ? String(value) : value.toFixed(1).replace(".", locale === "fr" ? "," : ".");
  return (
    <span>{t.rich("meta", { type: formatOf(contentType, name), unit, size, n: ltrNumber })}</span>
  );
}
