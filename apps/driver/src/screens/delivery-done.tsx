import { useEffect } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { formatDate } from "@fastgo/i18n";
import { Button, Icon, Ltr } from "@fastgo/ui";
import { useMissions } from "@/components/missions-provider";
import { StepHeading } from "@/components/pickup-parts";

/** AL13 (LIV-06): the delivery is over (the server said `finished`). Tracking code and the time in Africa/Tunis. No earnings, no cash (LIV-08/09, LIV-11). */
export function DeliveryDoneScreen() {
  const t = useTranslations("driverApp.deliveryDone");
  const locale = useLocale();
  const navigate = useNavigate();
  const { id = "" } = useParams();
  const { delivery, duty } = useMissions();
  const done = delivery.finished(id);
  useEffect(() => {
    // Nothing is known about this delivery here (a reload clears the memory): the list is the place.
    if (done === null && duty !== null) void navigate(`/${locale}/missions`, { replace: true });
  }, [done, duty, navigate, locale]);
  if (done === null) return null;
  return (
    <div className="flex flex-col items-center gap-5 px-4 py-8 text-center">
      <span className="flex size-16 items-center justify-center rounded-full bg-success-light text-success">
        <Icon name="check" size="xl" />
      </span>
      <StepHeading>{t("title")}</StepHeading>
      <p>
        {t.rich("body", {
          code: done.trackingCode,
          time: formatDate(done.at, locale, "time"),
          ltr: (c) => <Ltr>{c}</Ltr>,
        })}
      </p>
      <Button as={Link} to={`/${locale}/missions`} size="lg" fullWidth>
        {t("next")}
      </Button>
    </div>
  );
}
