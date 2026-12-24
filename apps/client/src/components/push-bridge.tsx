import { useEffect } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { getSession } from "@/lib/data/session";
import { appPush, pushPlugin, tappedTarget } from "~/lib/push";

let started = false;

/** APP-04: once the session is read, sends the token again; opens what a tapped notification names. Draws nothing. */
export function PushBridge() {
  const t = useTranslations("push");
  const locale = useLocale();
  const navigate = useNavigate();
  useEffect(() => {
    if (started) return;
    started = true;
    void appPush().start(getSession() !== null, t("metaTitle"));
  }, [t]);
  useEffect(() => {
    const plugin = pushPlugin();
    if (!plugin) return;
    let gone = false;
    const open = () =>
      void plugin.opened().then(
        ({ path }) => {
          if (!gone && path) void navigate(tappedTarget(path, locale, getSession() !== null));
        },
        () => {},
      );
    open();
    const listening = plugin.addListener("opened", open);
    return () => {
      gone = true;
      void listening.then((handle) => handle.remove());
    };
  }, [locale, navigate]);
  return null;
}
