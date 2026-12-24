"use client";

import { useTranslations } from "next-intl";
import { Alert, Button, Card, Ltr } from "@fastgo/ui";
import { Confirmation } from "@/components/confirmation";

/** The "ticket opened" answer of a contact request; it takes the focus, in place of the form. */
export function RequestSent({
  ticketId,
  kind,
  receiptEmail,
  onAgain,
  className,
}: {
  ticketId: string;
  kind: "mock" | "api";
  /** FE-06: the reference was also e-mailed (never on the mock). */
  receiptEmail: boolean;
  onAgain: () => void;
  className?: string;
}) {
  const t = useTranslations("contact");
  return (
    <Confirmation className={className}>
      <Card className="flex flex-col items-start gap-4">
        <Alert tone="success" className="w-full">
          <b>{t("success.title")}</b>
          <br />
          {t("success.ticket")} <Ltr mono>{ticketId}</Ltr>
          <br />
          {kind !== "api"
            ? t("success.text")
            : receiptEmail
              ? t("success.textEmail")
              : t("success.textApi")}
        </Alert>
        <Button variant="ghost" onClick={onAgain}>
          {t("success.again")}
        </Button>
      </Card>
    </Confirmation>
  );
}
