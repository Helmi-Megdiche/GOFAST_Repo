import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button, Field, Input } from "@fastgo/ui";
import { driverAuthPort, dutyPort } from "@/lib/data";
import { usesApi } from "@/lib/data/api-domains";
import { setDeviceId } from "@/lib/data/device-id";
import { createDevCashTool } from "@/lib/data/mock/dev-cash";
import { createDevOfferTool } from "@/lib/data/mock/dev-offers";
import { enrollDevice, getDeviceId } from "@/lib/data/mock/auth";
import { SAMI } from "@/lib/data/fixtures/drivers";

/**
 * A string that exists only in this screen's code (the catalogs are bundled whole, so a catalog text proves nothing).
 * `scripts/check-dist-no-dev.mjs` fails the build check if it is found in a production bundle.
 */
export const DEV_SCREEN_MARKER = "fg-driver-dev-enrolment-screen";

/**
 * Dev-only (see the route in app.tsx): marks this device as known for the fake driver Sami. The real enrolment is an open question.
 * It shows and stores no PIN.
 */
export function DevScreen() {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const [done, setDone] = useState(false);
  const [failed, setFailed] = useState(false);
  const [deviceIdText, setDeviceIdText] = useState("");
  const [deviceIdState, setDeviceIdState] = useState<"saved" | "invalid" | null>(null);
  const [offer, setOffer] = useState<
    "sent" | "sentNoDelay" | "offDuty" | "noSession" | "failed" | null
  >(null);

  // The cashier and the ceiling tools for the e2e (`window.__fgDevCash`): there is nothing to see, so no button and no text.
  useEffect(() => {
    if (usesApi("cash")) return;
    (window as unknown as { __fgDevCash?: unknown }).__fgDevCash =
      createDevCashTool(driverAuthPort());
  }, []);

  async function sendOffer(kind: "delay" | "noDelay") {
    const session = driverAuthPort().currentSession();
    if (session === null) return setOffer("noSession");
    const result = await createDevOfferTool(driverAuthPort(), dutyPort()).sendTestOffer(
      session.driverId,
      kind,
    );
    setOffer(
      result.ok
        ? kind === "noDelay"
          ? "sentNoDelay"
          : "sent"
        : result.reason === "offDuty"
          ? "offDuty"
          : "failed",
    );
  }

  return (
    <main
      id="main"
      data-dev-screen={DEV_SCREEN_MARKER}
      className="mx-auto flex min-h-dvh w-full max-w-xl flex-col gap-4 bg-surface px-4 pt-[calc(2rem+var(--inset-top))] pb-[calc(2rem+var(--inset-bottom))]"
    >
      <h1 className="text-xl font-semibold">{t("dev.title")}</h1>
      <p className="text-muted">{t("dev.body")}</p>
      {/* Staging: the auth domain is on the API, so the device is enrolled with `driver:enrol` and its id is pasted here. */}
      {usesApi("auth") ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const ok = setDeviceId(deviceIdText);
            setDeviceIdState(ok ? "saved" : "invalid");
            if (ok) setDeviceIdText("");
          }}
        >
          <Field
            label={t("dev.deviceIdLabel")}
            error={deviceIdState === "invalid" ? t("dev.deviceIdInvalid") : undefined}
          >
            <Input
              dir="ltr"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              value={deviceIdText}
              onChange={(event) => {
                setDeviceIdText(event.target.value);
                setDeviceIdState(null);
              }}
            />
          </Field>
          <Button type="submit" variant="secondary">
            {t("dev.deviceIdSave")}
          </Button>
          {deviceIdState === "saved" ? (
            <Alert tone="success">{t("dev.deviceIdSaved")}</Alert>
          ) : null}
        </form>
      ) : null}
      {/* The mock tables are not the server's: on the API these tools would say "known" and send offers to nobody. */}
      {usesApi("auth") ? null : (
        <>
          <Button
            onClick={() => {
              const ok = enrollDevice(getDeviceId(), SAMI.id);
              setDone(ok);
              setFailed(!ok);
            }}
          >
            {t("dev.enrol")}
          </Button>
          <Button
            variant="secondary"
            onClick={() => void sendOffer("delay").catch(() => setOffer("failed"))}
          >
            {t("dev.sendOffer")}
          </Button>
          <Button
            variant="secondary"
            onClick={() => void sendOffer("noDelay").catch(() => setOffer("failed"))}
          >
            {t("dev.sendOfferNoDelay")}
          </Button>
          <div data-testid="offer-result" className="flex flex-col gap-2 empty:hidden">
            {offer === "sent" ? <Alert tone="success">{t("dev.offerSent")}</Alert> : null}
            {offer === "sentNoDelay" ? (
              <Alert tone="success">{t("dev.offerSentNoDelay")}</Alert>
            ) : null}
            {offer === "offDuty" ? <Alert tone="warning">{t("dev.offerOffDuty")}</Alert> : null}
            {offer === "noSession" ? <Alert tone="warning">{t("dev.offerNoSession")}</Alert> : null}
            {offer === "failed" ? <Alert tone="error">{t("genericError")}</Alert> : null}
          </div>
          {done ? <Alert tone="success">{t("dev.done")}</Alert> : null}
          {failed ? <Alert tone="error">{t("genericError")}</Alert> : null}
        </>
      )}
      <Link to={`/${locale}/connexion`} className="font-medium text-orange-dark underline">
        {t("dev.toSignIn")}
      </Link>
    </main>
  );
}
