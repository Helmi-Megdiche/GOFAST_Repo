import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { formatDate } from "@fastgo/i18n";
import { Alert, Badge, Button, Icon, Ltr } from "@fastgo/ui";
import { CashDueBanner } from "@/components/cash-due-banner";
import { Money } from "@/components/format";
import { useMissions } from "@/components/missions-provider";
import { MoveProblem, StepHeading } from "@/components/pickup-parts";
import { problemKey } from "@/lib/delivery-proof";
import {
  itemId,
  photosOf,
  type QueueItem,
  type QueuedPhoto,
  type StoredProblem,
} from "@/lib/offline-queue";
import { phonePlatform } from "@/lib/platform";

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
 * AL15 (LIV-10): what waits to be sent, oldest first: an arrival, a pickup or failed pickup, a delivery proof or failed delivery
 * (tracking number, time in Africa/Tunis, the size of its photos), a cash entry (amount, time). "Réessayer maintenant" sends the queue again. What the server refused is listed above
 * until the driver has read it. On an iPhone, sending happens only while the app is open (R407, mockup IP06).
 */
export function PendingScreen() {
  const t = useTranslations("driverApp.offline");
  const locale = useLocale();
  const online = useOnline();
  const { delivery } = useMissions();
  const items = delivery.items;
  const refused = delivery.refusedCash;
  // One line per refused action: the two parcels of one failed delivery read as one.
  const actions = new Map<string, StoredProblem[]>();
  const notices: StoredProblem[] = [];
  for (const entry of delivery.problems) {
    if (entry.problem.kind === "notice") {
      notices.push(entry);
      continue;
    }
    const key = `${entry.missionId}|${entry.action}|${entry.problem.kind}|${entry.problem.reason}|${entry.proof}`;
    actions.set(key, [...(actions.get(key) ?? []), entry]);
  }

  return (
    <div className="flex flex-1 flex-col">
      {items.length === 0 && online ? null : (
        <div className="flex items-center gap-2 bg-warning-light px-4 py-3 text-warning">
          <Icon name="nowifi" />
          <span className="font-semibold">{online ? t("waitingTitle") : t("offlineTitle")}</span>
          <span className="ms-auto text-xs">{t("canContinue")}</span>
        </div>
      )}
      <CashDueBanner />
      <div className="flex flex-col gap-4 px-4 py-4">
        {notices.length === 0 ? null : (
          <section aria-labelledby="notices-heading" className="flex flex-col gap-2">
            <h2 id="notices-heading" className="font-semibold">
              {t("noticeHeading")}
            </h2>
            {notices.map((entry) => (
              <Alert key={entry.missionId} tone="warning" className="text-start">
                <p className="font-semibold">
                  <RefusedTitle entry={entry} />
                </p>
                <MoveProblem entry={entry} />
                <Button
                  size="md"
                  variant="secondary"
                  className="mt-2"
                  onClick={() => delivery.clearProblem(entry.missionId, entry.parcelId)}
                >
                  {t("refusedDismiss")}
                </Button>
              </Alert>
            ))}
          </section>
        )}
        {actions.size === 0 ? null : (
          <section aria-labelledby="refused-actions" className="flex flex-col gap-2">
            <h2 id="refused-actions" className="font-semibold">
              {t("refusedActionsHeading")}
            </h2>
            {[...actions].map(([key, entries]) => {
              const [first] = entries as [StoredProblem, ...StoredProblem[]];
              return (
                <Alert key={key} tone="error" className="text-start">
                  <p className="font-semibold">
                    <RefusedTitle entry={first} />
                  </p>
                  <RefusedWhy entry={first} />
                  <Button
                    size="md"
                    variant="secondary"
                    className="mt-2"
                    onClick={() => {
                      for (const e of entries) delivery.clearProblem(e.missionId, e.parcelId);
                    }}
                  >
                    {t("refusedDismiss")}
                  </Button>
                </Alert>
              );
            })}
          </section>
        )}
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
            <p className="text-sm text-muted">{t("body", { count: items.length })}</p>
            {phonePlatform() === "ios" ? (
              <p className="text-sm font-semibold">{t("keepOpen")}</p>
            ) : null}
            <ul
              aria-label={t("listLabel")}
              className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface"
            >
              {items.map((item) => (
                <Row key={itemId(item)} item={item} stuck={delivery.isStuck(item)} />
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

/** What an action is called, in a line of the list and above its refusal. */
const TITLES = {
  proof: "proofTitle",
  failure: "failureTitle",
  arrival: "arrivalTitle",
  pickup: "pickupTitle",
  pickupFailure: "pickupFailureTitle",
} as const;

function RefusedTitle({ entry }: { entry: StoredProblem }) {
  const t = useTranslations("driverApp.offline");
  return t.rich(TITLES[entry.action], { code: entry.trackingCode, ltr: (c) => <Ltr>{c}</Ltr> });
}

function RefusedWhy({ entry }: { entry: StoredProblem }) {
  const t = useTranslations("driverApp.delivery");
  if (entry.action !== "proof" && entry.action !== "failure") return <MoveProblem entry={entry} />;
  return <p>{t(`problem.${problemKey(entry.problem, entry.action, entry.proof)}`)}</p>;
}

/** The weight of an item's photos in kilobytes, each file once (the two parcels of a failed delivery share one). */
function photoSize(photos: QueuedPhoto[], locale: string): string {
  const files = new Map(photos.map((p) => [p.file, p.bytes]));
  const bytes = [...files.values()].reduce((a, b) => a + b, 0);
  // Latin digits in Arabic, like every number of the app.
  const format = new Intl.NumberFormat(locale === "ar" ? "ar-TN-u-nu-latn" : locale);
  return format.format(Math.max(1, Math.round(bytes / 1000)));
}

function Row({ item, stuck }: { item: QueueItem; stuck: boolean }) {
  const t = useTranslations("driverApp.offline");
  const locale = useLocale();
  const time = formatDate(item.queuedAt, locale, "time");
  const photos = photosOf(item);
  const sizeValues = {
    time,
    size: photoSize(photos, locale),
    ltr: (c: ReactNode) => <Ltr>{c}</Ltr>,
  };
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <Icon name={photos.length === 0 ? "clock" : "cam"} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-semibold">
          {item.kind === "cash"
            ? t.rich("cashTitle", {
                amount: () => <Money millimes={item.collectedMillimes ?? item.expectedMillimes} />,
              })
            : t.rich(TITLES[item.kind], {
                code: item.trackingCode,
                ltr: (c) => (
                  <span className="whitespace-nowrap">
                    <Ltr>{c}</Ltr>
                  </span>
                ),
              })}
        </span>
        <span className="text-xs text-muted">
          {item.kind === "cash"
            ? t.rich("cashSub", { code: item.trackingCode, time, ltr: (c) => <Ltr>{c}</Ltr> })
            : item.kind === "arrival" || item.kind === "pickup"
              ? t("proofTime", { time })
              : item.kind === "proof" && item.request.proof.kind === "code"
                ? item.request.proof.checkedOffline
                  ? t("proofCodeChecked", { time })
                  : t("proofTime", { time })
                : t.rich(
                    item.kind === "proof" && item.request.proof.kind === "signatureAndPhoto"
                      ? "proofSignatureSub"
                      : "photoSub",
                    sizeValues,
                  )}
        </span>
        {stuck ? <span className="text-xs text-warning">{t("stuck")}</span> : null}
      </span>
      <Badge tone="warning">{t("pending")}</Badge>
    </li>
  );
}
