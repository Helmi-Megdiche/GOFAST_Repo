"use client";

import { useFormatter, useTranslations } from "next-intl";
import type { ServiceCode } from "@fastgo/domain";
import { Alert, Button } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";

/** The two answers of the zone check (W05), the same for the mock and the API. */
export function InZone({ services }: { services: ServiceCode[] }) {
  const t = useTranslations("zones");
  const o = useTranslations("offers");
  const format = useFormatter();
  return (
    <>
      <Alert tone="success">
        <b>{t("inZone.title")}</b>
        {/* No service priced there: no empty "available services" line. */}
        {services.length > 0 ? (
          <>
            <br />
            {t("inZone.text", {
              services: format.list(
                services.map((code) => o(`${code}.name`)),
                { type: "conjunction" },
              ),
            })}
          </>
        ) : null}
      </Alert>
      <Button as={Link} href="/commander" fullWidth>
        {t("inZone.order")}
      </Button>
    </>
  );
}

export function OutOfZoneAnswer() {
  const t = useTranslations("zones");
  return (
    <>
      <Alert tone="warning">
        <b>{t("outOfZone.title")}</b>
        <br />
        {t("outOfZone.text")}
      </Alert>
      <Button as={Link} href="/contact" variant="ghost">
        {t("outOfZone.request")}
      </Button>
    </>
  );
}
