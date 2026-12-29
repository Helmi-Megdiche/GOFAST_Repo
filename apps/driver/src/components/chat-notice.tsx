import { Link, useMatch } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Badge, Icon, Ltr } from "@fastgo/ui";
import { useChats } from "@/components/chat-provider";
import { useMissions } from "@/components/missions-provider";

/**
 * ESP-07, DR6: a customer message is waiting. One line on the missions list, the screen between two stops: a step is not interrupted,
 * and its own "Écrire au client" counts what is not read. No sound and no vibration. Not while an offer is waiting (AL05 comes first).
 */
export function ChatNotice() {
  const t = useTranslations("driverApp.chat");
  const locale = useLocale();
  const { missions, offers, delivery } = useMissions();
  const { view } = useChats();
  const unread = (id: string) => view(id).chat?.unread ?? 0;
  const onList = useMatch("/:locale/missions") !== null;
  const mission =
    !onList || offers.length > 0
      ? undefined
      : missions.find(
          (m) =>
            // Finished here, not yet told to the server: its chat screen is closed.
            delivery.finished(m.id) === null && unread(m.id) > 0,
        );
  return (
    // Always there, so a screen reader hears what appears in it.
    <div aria-live="polite">
      {mission === undefined ? null : (
        <Link
          to={`/${locale}/missions/${mission.id}/messages`}
          className="mx-4 mt-3 flex min-h-12 items-center gap-3 rounded-xl bg-info-light px-3 py-2 text-sm font-semibold text-info-dark"
        >
          <Icon name="msg" className="flex-none" />
          <span className="min-w-0 flex-1">{t("notice")}</span>
          <Badge tone="orange">
            <span aria-hidden="true">
              <Ltr>{unread(mission.id)}</Ltr>
            </span>
            <span className="sr-only">
              {t.rich("unread", { count: () => <Ltr>{unread(mission.id)}</Ltr> })}
            </span>
          </Badge>
        </Link>
      )}
    </div>
  );
}
