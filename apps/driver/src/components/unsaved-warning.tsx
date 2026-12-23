import { useTranslations } from "use-intl";
import { Alert } from "@fastgo/ui";
import { useMissions } from "@/components/missions-provider";

/**
 * LIV-10, #490: the phone has no room to store what waits to be sent (a code, a cash entry): it is lost if the app closes. In the shell,
 * so the driver sees it wherever they are (AL13, the missions list, AL15, AL09), until it is sent or a write works again.
 */
export function UnsavedWarning() {
  const t = useTranslations("driverApp.offline");
  const { delivery } = useMissions();
  if (!delivery.unsaved) return null;
  return (
    <Alert tone="warning" className="mx-4 mt-4 text-start font-semibold">
      {t("unsaved")}
    </Alert>
  );
}
