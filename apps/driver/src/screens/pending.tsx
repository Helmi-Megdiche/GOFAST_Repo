import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { formatDate } from "@fastgo/i18n";
import { Alert, Badge, Button, Icon, Ltr } from "@fastgo/ui";
import { Money } from "@/components/format";
import { useMissions } from "@/components/missions-provider";
import { StepHeading } from "@/components/pickup-parts";
import type { QueueItem } from "@/lib/offline-queue";

/** Whether the phone says it is online (the `online` and `offline` events). */
function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

/**
 * AL15 (LIV-10): what waits to be sent, oldest first: a delivery proof (tracking number, time in Africa/Tunis), a cash entry (amount, time).
 * "Réessayer maintenant" sends the queue again. The photo line of the mockup is left out: photos need the network (not queued).
 */
export function PendingScreen() {
  const t = useTranslations("driverApp.offline");
  const locale = useLocale();
  const online = useOnline();
  const { delivery } = useMissions();
  const items = delivery.items;
  const refused = delivery.refusedCash;

  return (
    <div className="flex flex-1 flex-col">
      <div className="flex items-center gap-2 bg-warning-light px-4 py-3 text-warning">
        <Icon name="nowifi" />
        <span className="font-semibold">{online ? t("waitingTitle") : t("offlineTitle")}</span>
        <span className="ms-auto text-xs">{t("canContinue")}</span>
      </div>
      <div className="flex flex-col gap-4 px-4 py-4">
        {refused.length === 0 ? null : (
          <section aria-labelledby="refused-heading" className="flex flex-col gap-2">
            <h2 id="refused-heading" className="font-semibold">
              {t("refusedHeading")}
            </h2>
            {refused.map((entry) => (
              <Alert key={entry.missionId} tone="error" className="text-start">
                <p className="font-semibold">
                  {t.rich("refusedLine", {
                    code: entry.trackingCode,
                    ltr: (c) => <Ltr>{c}</Ltr>,
                    amount: () => (
                      <Money millimes={entry.collectedMillimes ?? entry.expectedMillimes} />
                    ),
                  })}
                </p>
                <p>{t(`refusal.${entry.reason}`)}</p>
                <Button
                  size="md"
                  variant="secondary"
                  className="mt-2"
                  onClick={() => delivery.dismissRefusedCash(entry.missionId)}
                >
                  {t("refusedDismiss")}
                </Button>
              </Alert>
            ))}
          </section>
        )}
        {items.length === 0 ? (
          <p role="status" className="text-muted">
            {t("empty")}
          </p>
        ) : (
          <>
            <StepHeading>{t("bannerTitle", { count: items.length })}</StepHeading>
            <p className="text-sm text-muted">{t("body")}</p>
            <ul
              aria-label={t("listLabel")}
              className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface"
            >
              {items.map((item) => (
                <Row key={rowKey(item)} item={item} />
              ))}
            </ul>
            <Button
              variant="secondary"
              size="lg"
              fullWidth
              disabled={delivery.sending}
              onClick={() => void delivery.retry()}
            >
              <Icon name="ref" />
              {delivery.sending ? t("sending") : t("retry")}
            </Button>
          </>
        )}
        <Link
          to={`/${locale}/missions`}
          className="text-center text-sm font-semibold text-orange-dark underline"
        >
          {t("back")}
        </Link>
      </div>
    </div>
  );
}

const rowKey = (item: QueueItem) =>
  item.kind === "proof" ? `p-${item.request.eventId}` : `c-${item.idempotencyKey}`;

function Row({ item }: { item: QueueItem }) {
  const t = useTranslations("driverApp.offline");
  const locale = useLocale();
  const time = formatDate(item.queuedAt, locale, "time");
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <Icon name="clock" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-semibold">
          {item.kind === "proof"
            ? t.rich("proofTitle", {
                code: item.trackingCode,
                ltr: (c) => <Ltr>{c}</Ltr>,
              })
            : t.rich("cashTitle", {
                amount: () => <Money millimes={item.collectedMillimes ?? item.expectedMillimes} />,
              })}
        </span>
        <span className="text-xs text-muted">
          {item.kind === "proof"
            ? item.request.proof.kind === "code" && item.request.proof.checkedOffline
              ? t("proofCodeChecked", { time })
              : t("proofTime", { time })
            : t.rich("cashSub", { code: item.trackingCode, time, ltr: (c) => <Ltr>{c}</Ltr> })}
        </span>
      </span>
      <Badge tone="warning">{t("pending")}</Badge>
    </li>
  );
}
