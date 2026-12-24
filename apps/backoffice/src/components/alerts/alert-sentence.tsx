import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import { dateOnlyToInstant } from "@/lib/dates";
import { alertNumber, type LiveAlert } from "@/lib/live";

/** What the sentence of an alert reads: a frame of /v1/live, or a line of /v1/alerts (it also names the driver). */
type Said = Pick<
  LiveAlert,
  "kind" | "tracking_number" | "document_number" | "ticket_ref" | "vehicle_paper"
> & { driver?: { name: string } | null };

/**
 * The sentence of an alert. Most kinds are one catalog key with a number; a vehicle paper (GES-03) says which paper, the plate (else the
 * driver, when the alert names them) and the last valid day.
 */
export function useAlertSentence() {
  const t = useTranslations("backoffice.shell.alerts");
  const locale = useLocale() as Locale;
  const say = (alert: Said, number: ReactNode, name: (driver: string) => ReactNode): ReactNode => {
    const paper = alert.kind === "vehiclePaperEnding" ? alert.vehicle_paper : null;
    if (!paper) return t.rich(`kind.${alert.kind}`, { n: () => number });
    const who = paper.plate ? "plate" : alert.driver ? "driver" : "none";
    return t.rich(`vehiclePaper.${paper.paper}.${who}`, {
      n: () => (paper.plate ? number : name(alert.driver?.name ?? "")),
      date: () => formatDate(dateOnlyToInstant(paper.until), locale, "mediumDate"),
    });
  };
  return {
    /** On screen: `number` is what the alert names (`alertNumber`), kept left to right. */
    rich: (alert: Said, number: ReactNode) => say(alert, number, (d) => <bdi>{d}</bdi>),
    /** As plain text, for the accessible names. */
    text: (alert: Said) =>
      ([] as ReactNode[]).concat(say(alert, alertNumber(alert), (d) => d)).join(""),
  };
}
