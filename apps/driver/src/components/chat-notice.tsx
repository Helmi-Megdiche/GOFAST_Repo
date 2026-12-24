import { Link, useMatch } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Icon, Ltr } from "@fastgo/ui";
import { useChats } from "@/components/chat-provider";
import { useMissions } from "@/components/missions-provider";

/**
 * ESP-07: a customer message is waiting and the driver is on another screen. No sound and no vibration. Not while an offer is waiting
 * (AL05 comes first).
 */
export function ChatNotice() {
  const t = useTranslations("driverApp.chat");
  const locale = useLocale();
  const { missions, offers, delivery } = useMissions();
  const { view } = useChats();
  const openId = useMatch("/:locale/missions/:id/messages")?.params.id;
  const mission =
    offers.length > 0
      ? undefined
      : missions.find(
          (m) =>
            m.id !== openId &&
            // Finished here, not yet told to the server: its chat screen is closed.
            delivery.finished(m.id) === null &&
            (view(m.id).chat?.unread ?? 0) > 0,
        );
  return (
    // Always there, so a screen reader hears what appears in it.
    <div aria-live="polite">
      {mission === undefined ? null : (
        <div
          role="status"
          className="mx-4 my-3 flex items-center gap-3 rounded-xl bg-info-light ps-3 text-sm font-semibold text-info-dark"
        >
          <Icon name="msg" />
          <span className="min-w-0 flex-1 py-3">
            {t.rich("notice", {
              code: () => (
                <Ltr mono className="whitespace-nowrap">
                  {mission.trackingCode}
                </Ltr>
              ),
            })}
          </span>
          <Link
            to={`/${locale}/missions/${mission.id}/messages`}
            className="flex min-h-12 min-w-12 items-center justify-center px-3 underline"
          >
            {t("read")}
          </Link>
        </div>
      )}
    </div>
  );
}
