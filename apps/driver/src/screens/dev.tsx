import { useState } from "react";
import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button } from "@fastgo/ui";
import { enrollDevice, getDeviceId } from "@/lib/data/mock/auth";
import { SAMI } from "@/lib/data/fixtures/drivers";

/**
 * Dev-only (see lib/dev.ts): marks this device as known for the fake driver Sami. The real enrolment is an open question.
 * It shows and stores no PIN.
 */
export function DevScreen() {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const [done, setDone] = useState(false);
  const [failed, setFailed] = useState(false);

  return (
    <main
      id="main"
      className="mx-auto flex min-h-dvh w-full max-w-xl flex-col gap-4 bg-surface px-4 py-8"
    >
      <h1 className="text-xl font-semibold">{t("dev.title")}</h1>
      <p className="text-muted">{t("dev.body")}</p>
      <Button
        onClick={() => {
          const ok = enrollDevice(getDeviceId(), SAMI.id);
          setDone(ok);
          setFailed(!ok);
        }}
      >
        {t("dev.enrol")}
      </Button>
      {done ? <Alert tone="success">{t("dev.done")}</Alert> : null}
      {failed ? <Alert tone="error">{t("genericError")}</Alert> : null}
      <Link to={`/${locale}/connexion`} className="font-medium text-orange-dark underline">
        {t("dev.toSignIn")}
      </Link>
    </main>
  );
}
