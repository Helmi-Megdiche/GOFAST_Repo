import { useEffect, useRef } from "react";
import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { millimesInputText } from "@fastgo/domain";
import { formatDate } from "@fastgo/i18n";
import { Alert, Badge, Button, Icon, Ltr, cn } from "@fastgo/ui";
import { TitleBar } from "@/components/title-bar";
import { BigAmount } from "@/components/big-amount";
import { BigButton } from "@/components/big-button";
import { DateTime, Money } from "@/components/format";
import { useMissions } from "@/components/missions-provider";
import type { CashCeiling, CashSegment, CashSession } from "@/lib/data";
import { useCash } from "@/lib/use-cash";

const SEGMENTS: CashSegment[] = ["b2b", "b2c"];
const BAR: Record<CashCeiling["state"], string> = {
  ok: "bg-orange",
  warn: "bg-warning",
  reached: "bg-danger",
};

/** The share of the ceiling held, 0 to 100, as a whole number (display only: the state comes from the server). */
const share = (c: CashCeiling) =>
  c.ceilingMillimes <= 0
    ? 0
    : Math.min(100, Math.floor((c.heldMillimes * 100) / c.ceilingMillimes));

/**
 * AL16 (LIV-09, FIN-06): the driver's own open session. Total, COD and port, the collections, the ceiling of each segment with its
 * progress, the warning near the ceiling and the block at the ceiling (R701, R304, T45), the handover time and the late mark, and the button
 * to hand over. The server decides every state; the screen only shows it.
 */
export function CashScreen() {
  const t = useTranslations("driverApp.cash");
  const tApp = useTranslations("driverApp");
  const locale = useLocale();
  const { load, reload } = useCash();
  const { delivery } = useMissions();
  // A cash entry that waits for the network is not in the session yet: send it first, read the caisse again once it is gone.
  const queued = delivery.items.some((i) => i.kind === "cash");
  const wasQueued = useRef(queued);
  useEffect(() => {
    if (queued) void delivery.retry();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (wasQueued.current && !queued) void reload();
    wasQueued.current = queued;
  }, [queued, reload]);

  if (load.status !== "ok")
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-8 text-center">
        <TitleBar>{t("title")}</TitleBar>
        {load.status === "error" ? (
          <>
            <Alert tone="error" className="w-full text-start">
              {t("loadError")}
            </Alert>
            <Button variant="secondary" onClick={() => void reload()}>
              {t("loadRetry")}
            </Button>
          </>
        ) : (
          <p role="status" className="text-muted">
            {tApp("loading")}
          </p>
        )}
      </div>
    );

  const { open, pending } = load;
  return (
    <div className="flex flex-1 flex-col">
      <TitleBar>{t("title")}</TitleBar>
      {open === null ? (
        <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
          <span className="flex size-24 items-center justify-center rounded-full bg-fill">
            <Icon name="cash" size="xl" />
          </span>
          <h2 className="font-display text-xl font-semibold">{t("emptyTitle")}</h2>
          <p className="text-muted">{t("emptyBody")}</p>
        </div>
      ) : (
        <OpenSession session={open} queued={queued} />
      )}
      {pending.map((session) => {
        // WA8: closed with no gap because they never confirmed: nothing was decided.
        const unconfirmed = session.settledWithoutDriver && session.gapMillimes === 0;
        return (
          <section
            key={session.id}
            className="mx-4 mb-4 flex flex-col gap-2 rounded-2xl border border-line bg-surface p-4"
          >
            <h2 className="font-semibold">
              {unconfirmed
                ? t("unconfirmedTitle")
                : session.settledWithoutDriver
                  ? t("settledTitle")
                  : t("pendingTitle")}
            </h2>
            <p className="text-sm">
              {session.settledWithoutDriver
                ? t.rich(unconfirmed ? "unconfirmedBody" : "settledBody", {
                    when: () => <DateTime value={session.countedAt ?? session.openedAt} />,
                  })
                : session.status === "declared"
                  ? t.rich("pendingDeclared", {
                      amount: () => <Money millimes={session.declaredMillimes ?? 0} />,
                    })
                  : t("pendingCounted")}
            </p>
            <Button as={Link} to={`/${locale}/caisse/remise/${session.id}`} variant="secondary">
              {session.settledWithoutDriver ? t("settledOpen") : t("pendingOpen")}
            </Button>
          </section>
        );
      })}
    </div>
  );
}

function OpenSession({ session, queued }: { session: CashSession; queued: boolean }) {
  const t = useTranslations("driverApp.cash");
  const locale = useLocale();
  const tOffline = useTranslations("driverApp.offline");
  const { delivery } = useMissions();
  const ceilings = session.ceilings;
  return (
    <>
      <header className="mx-4 mt-4 flex flex-col gap-2 rounded-2xl border border-hero-edge bg-hero px-4 py-5 text-on-inverse">
        <p className="text-sm text-on-inverse-muted">{t("title")}</p>
        <BigAmount
          millimes={session.expected.total}
          className="font-display text-3xl font-bold"
          testId="cash-total"
        />
        {ceilings === null
          ? null
          : SEGMENTS.filter((s) => session.expected[s] > 0 || ceilings[s].heldMillimes > 0).map(
              (segment) => {
                const c = ceilings[segment];
                return (
                  <div key={segment} className="mt-1 flex flex-col gap-1">
                    <div
                      role="progressbar"
                      aria-label={t("progressLabel", { segment: t(`segment.${segment}`) })}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={share(c)}
                      className="h-2 overflow-hidden rounded-full bg-inverse-line"
                    >
                      <div
                        className={cn("h-full rounded-full", BAR[c.state])}
                        style={{ width: `${share(c)}%` }}
                      />
                    </div>
                    <p className="text-xs text-on-inverse-muted">
                      {t.rich("ceilingLine", {
                        segment: t(`segment.${segment}`),
                        held: () => <Money millimes={c.heldMillimes} />,
                        ceiling: () => <Money millimes={c.ceilingMillimes} />,
                      })}
                    </p>
                  </div>
                );
              },
            )}
      </header>
      <div className="flex flex-1 flex-col gap-4 px-4 py-4">
        {ceilings === null
          ? null
          : SEGMENTS.map((segment) => {
              const state = ceilings[segment].state;
              if (state === "ok") return null;
              return (
                <div key={segment} data-testid={`ceiling-${segment}-${state}`}>
                  <Alert tone={state === "reached" ? "error" : "warning"} className="text-start">
                    {t(state, { segment: t(`segment.${segment}`) })}
                  </Alert>
                </div>
              );
            })}
        {session.late ? (
          <Alert tone="error" className="text-start">
            <Badge tone="danger" className="me-2">
              {t("late")}
            </Badge>
            {t("lateBody")}
          </Alert>
        ) : null}
        {/* Side by side while the two amounts fit, else one under the other (large text). */}
        <div className="flex flex-wrap gap-2">
          <div className="flex min-w-min flex-1 basis-[45%] flex-col gap-1 rounded-2xl border border-line bg-surface p-4">
            <span className="text-xs text-muted">{t("cod")}</span>
            <b className="text-xl whitespace-nowrap">
              <Ltr>{formatNumber(session.expected.cod, locale)}</Ltr>
            </b>
          </div>
          <div className="flex min-w-min flex-1 basis-[45%] flex-col gap-1 rounded-2xl border border-line bg-surface p-4">
            <span className="text-xs text-muted">{t("freight")}</span>
            <b className="text-xl whitespace-nowrap">
              <Ltr>{formatNumber(session.expected.freight, locale)}</Ltr>
            </b>
          </div>
        </div>
        <ul
          aria-label={t("entriesLabel")}
          className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface"
        >
          {session.entries.map((entry) => (
            <li key={entry.id} className="flex items-center gap-3 px-4 py-3">
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <Ltr className="font-mono text-sm font-medium">{entry.trackingCode}</Ltr>
                <span className="text-xs text-muted">
                  {t("entrySub", {
                    kind: t(entry.kind),
                    time: formatDate(entry.collectedAt, locale, "time"),
                  })}
                </span>
              </span>
              <b>
                <Ltr>{formatNumber(entry.collectedMillimes, locale)}</Ltr>
              </b>
            </li>
          ))}
        </ul>
        <div className="mt-auto flex flex-col gap-3">
          {session.handoverDueAt === null ? null : (
            <p className="text-center text-xs text-muted">
              {t.rich("due", {
                when: () => <Ltr>{formatDate(session.handoverDueAt!, locale, "dateTime")}</Ltr>,
              })}
            </p>
          )}
          {queued ? (
            <>
              <Alert tone="warning" className="text-start">
                {t("queuedBlock")}
              </Alert>
              <BigButton
                variant="secondary"
                disabled={delivery.sending}
                onClick={() => void delivery.retry()}
              >
                {delivery.sending ? tOffline("sending") : tOffline("retry")}
              </BigButton>
              <BigButton disabled>{t("handover")}</BigButton>
            </>
          ) : (
            <BigButton as={Link} to={`/${locale}/caisse/remise/${session.id}`}>
              {t("handover")}
            </BigButton>
          )}
        </div>
      </div>
    </>
  );
}

/** An amount without the unit, as the mockup's COD and port tiles and lines show it ("168,500"). */
const formatNumber = millimesInputText;
