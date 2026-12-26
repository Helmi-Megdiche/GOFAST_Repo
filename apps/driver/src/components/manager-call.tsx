import { useTranslations } from "use-intl";
import { Button, Icon, Ltr } from "@fastgo/ui";
import { formatPhone } from "@fastgo/domain";

/** AL20: the call button of the help screen. The number is the session's `managerPhone` (`+216` and 8 digits). */
export function ManagerCall({ phone }: { phone: string }) {
  const t = useTranslations("driverApp.profile");
  return (
    <Button as="a" href={`tel:${phone}`} variant="secondary" size="lg" fullWidth>
      <Icon name="phone" />
      <span className="flex flex-col items-center leading-tight">
        <span>{t("callManager")}</span>
        <span className="text-xs font-normal">
          <Ltr>{formatPhone(phone)}</Ltr>
        </span>
      </span>
    </Button>
  );
}
