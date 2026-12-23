import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Badge, Button, Icon, cn, type IconName } from "@fastgo/ui";
import { useMissions } from "@/components/missions-provider";
import { usePosition } from "@/components/position-tracker";
import {
  permissionsPort,
  type PermissionName,
  type PermissionState,
  type PermissionStates,
} from "@/lib/permissions";
import { markPermissionsSeen } from "@/lib/permissions-seen";
import { isIphoneApp } from "@/lib/positions/platform";

const ROWS: { name: PermissionName; icon: IconName }[] = [
  { name: "location", icon: "pin" },
  { name: "notifications", icon: "bell" },
  { name: "camera", icon: "cam" },
];

/**
 * AL02 (Android and browser) and IP03 (iPhone): the three permissions, never a condition to go on. Inside the shell, so the position
 * of a duty period goes on while the driver is here.
 */
export function PermissionsScreen() {
  const t = useTranslations("driverApp.permissions");
  const locale = useLocale();
  const navigate = useNavigate();
  const { duty, busy, setOnDuty } = useMissions();
  const { resume } = usePosition();
  const iphone = isIphoneApp();
  const port = permissionsPort();
  const [states, setStates] = useState<PermissionStates | null>(null);
  const [announced, setAnnounced] = useState("");
  // Android shows no dialog for the exact position once refused twice: after an "approximate" answer the settings are offered.
  const [stillApproximate, setStillApproximate] = useState(false);
  const chips = useRef<Partial<Record<PermissionName, HTMLSpanElement | null>>>({});
  const focusOn = useRef<PermissionName | null>(null);
  const leaving = useRef(false);

  // No answer: the rows keep what they showed.
  const read = useCallback(() => port.check().then(setStates, () => undefined), [port]);

  useEffect(() => {
    void read();
    // Back from the phone's settings or a dialog.
    const onBack = () => {
      if (document.visibilityState !== "hidden") void read();
    };
    document.addEventListener("visibilitychange", onBack);
    window.addEventListener("focus", onBack);
    return () => {
      document.removeEventListener("visibilitychange", onBack);
      window.removeEventListener("focus", onBack);
    };
  }, [read]);

  // The button that had the focus is gone once the row is granted: the chip takes it.
  useEffect(() => {
    const name = focusOn.current;
    if (name === null || states?.[name] !== "granted") return;
    focusOn.current = null;
    chips.current[name]?.focus();
  }, [states]);

  async function allow(name: PermissionName) {
    focusOn.current = name;
    try {
      const next = await port.request(name);
      setStates(next);
      setAnnounced(
        t("announce", { permission: t(`names.${name}`), state: stateText(name, next[name]) }),
      );
      if (name === "location") {
        setStillApproximate(next.location === "approximate");
        if (duty?.onDuty) resume();
      }
    } catch {
      void read();
    }
  }

  function stateText(name: PermissionName, state: PermissionState): string {
    if (state === "granted") return t(`granted.${name}`);
    if (state === "approximate") return t("approximate");
    if (state === "blocked") return t("blocked");
    return state === "missing" ? t("missing") : t("allow");
  }

  async function goOn() {
    if (leaving.current) return;
    leaving.current = true;
    markPermissionsSeen();
    // IP03: the button starts the duty period. A refusal or a failure shows on the home screen.
    if (iphone && duty?.onDuty !== true) await setOnDuty(true);
    navigate(`/${locale}/missions`, { replace: true });
  }

  const settingsButton = (name: PermissionName) =>
    port.openSettings ? (
      <Button
        variant="secondary"
        aria-label={t("openSettingsName", { permission: t(`names.${name}`) })}
        onClick={() => void port.openSettings?.()}
      >
        {t("openSettings")}
      </Button>
    ) : null;

  return (
    <div className="flex flex-1 flex-col bg-surface">
      <div className="flex flex-col gap-4 px-4 pt-8">
        <h1 className="font-display text-2xl font-semibold">
          {iphone ? t("titleIphone") : t("title")}
        </h1>
        {iphone ? null : <p className="text-muted">{t("intro")}</p>}
        <ul className="flex flex-col rounded-lg border border-line px-4 py-1">
          {ROWS.map(({ name, icon }) => {
            const state = states?.[name];
            const askable = state === "ask" || state === "approximate";
            return (
              <li key={name} className="border-b border-row-line py-2 last:border-b-0">
                <div className="flex min-h-11 flex-wrap items-center gap-2">
                  <Icon name={icon} />
                  <span className="flex-1 font-semibold">{t(`names.${name}`)}</span>
                  {state === "granted" ? (
                    <span
                      tabIndex={-1}
                      ref={(element) => {
                        chips.current[name] = element;
                      }}
                    >
                      <Badge tone="success" icon="check">
                        {t(`granted.${name}`)}
                      </Badge>
                    </span>
                  ) : null}
                  {askable ? (
                    <Button
                      variant="secondary"
                      aria-label={t("allowName", { permission: t(`names.${name}`) })}
                      onClick={() => void allow(name)}
                    >
                      {t("allow")}
                    </Button>
                  ) : null}
                  {state === "blocked" ? settingsButton(name) : null}
                  {state === "approximate" && stillApproximate ? settingsButton(name) : null}
                  {state === "missing" ? (
                    <span className="text-sm text-muted">{t("missing")}</span>
                  ) : null}
                </div>
                {state === "approximate" ? (
                  <p className="pb-1 text-sm text-muted">{t("approximate")}</p>
                ) : null}
                {state === "blocked" && !port.openSettings ? (
                  <p className="pb-1 text-sm text-muted">{t("blocked")}</p>
                ) : null}
              </li>
            );
          })}
        </ul>
        <div
          className={cn(
            "flex items-start gap-2.5 rounded-lg px-3.5 py-3 text-sm",
            iphone ? "bg-warning-light text-alert-warning" : "bg-info-light text-alert-info",
          )}
        >
          <Icon name="warn" className="mt-px" />
          <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
            <p>{iphone ? t("noteIphone") : t("noteEnergy")}</p>
            {!iphone && port.openSettings ? (
              <Button variant="secondary" size="sm" onClick={() => void port.openSettings?.()}>
                {t("openSettings")}
              </Button>
            ) : null}
          </div>
        </div>
        <p role="status" className="sr-only">
          {announced}
        </p>
      </div>
      <div className="mt-auto px-4 pt-4 pb-[calc(1rem+var(--inset-bottom))]">
        <Button size="lg" fullWidth disabled={busy} onClick={() => void goOn()}>
          {iphone && duty?.onDuty !== true ? t("startDuty") : t("continue")}
        </Button>
      </div>
    </div>
  );
}
