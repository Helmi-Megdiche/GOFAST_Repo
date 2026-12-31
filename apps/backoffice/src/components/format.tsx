import { Fragment, type ReactNode } from "react";
import { useLocale } from "next-intl";
import { formatDateParts, formatMillimes, type DateStyle, type Locale } from "@fastgo/i18n";
import { Ltr } from "@fastgo/ui";
import { dateOnlyToInstant } from "@/lib/dates";

/** An amount in millimes for the current language, always left-to-right. */
export function Money({ millimes }: { millimes: number }) {
  const locale = useLocale() as Locale;
  return <Ltr>{formatMillimes(millimes, locale)}</Ltr>;
}

/** An amount with its sign, "+2,000 TND" or "-5,000 TND". */
export function SignedMoney({ millimes }: { millimes: number }) {
  const locale = useLocale() as Locale;
  return (
    <Ltr>
      {millimes > 0 ? "+" : ""}
      {formatMillimes(millimes, locale)}
    </Ltr>
  );
}

/** Rich-text tag `<n>…</n>` of the catalogs: a number kept left-to-right inside a sentence that follows the page direction. */
export const ltrNumber = (chunks: ReactNode) => <Ltr>{chunks}</Ltr>;

/** What a person typed (a name, a company, an address, a landmark), isolated so Latin text keeps its own order inside Arabic text. */
export function Name({ children }: { children: ReactNode }) {
  return <bdi>{children}</bdi>;
}

/** Several names, each one isolated, between the language's separator (the catalog's, e.g. the Arabic comma). */
export function Names({ names, separator }: { names: string[]; separator: string }) {
  return (
    <>
      {names.map((name, index) => (
        <Fragment key={index}>
          {index > 0 ? separator : null}
          <Name>{name}</Name>
        </Fragment>
      ))}
    </>
  );
}

/** A UTC instant shown in Africa/Tunis; the time stays left-to-right inside Arabic text. */
export function DateTime({
  value,
  style = "dateTime",
}: {
  value: Date | string | number;
  style?: DateStyle;
}) {
  const locale = useLocale() as Locale;
  const parts = formatDateParts(value, locale, style);
  return (
    <span>
      {parts.map((part, index) =>
        part.ltr ? <Ltr key={index}>{part.text}</Ltr> : <span key={index}>{part.text}</span>,
      )}
    </span>
  );
}

/** A calendar date (YYYY-MM-DD, no time) in the current language. Arabic reads it in Arabic order (S3), as `DateTime` does. */
export function DateOnly({ value, style = "date" }: { value: string; style?: DateStyle }) {
  return <DateTime value={dateOnlyToInstant(value)} style={style} />;
}

/** A billed month (YYYY-MM) as "month year". */
export function Month({ value }: { value: string }) {
  return <DateTime value={dateOnlyToInstant(`${value}-01`)} style="month" />;
}

/** The same for a place that takes a string only (a page title): the isolation marks, in Arabic alone. */
export function useIsolated(): (text: string) => string {
  const locale = useLocale();
  return (text) => (locale === "ar" ? `\u2068${text}\u2069` : text);
}
