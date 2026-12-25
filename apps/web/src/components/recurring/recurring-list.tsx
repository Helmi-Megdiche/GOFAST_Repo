"use client";

import { useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, Dialog, Icon, Ltr, type BadgeTone } from "@fastgo/ui";
import { useLoader } from "@/components/account/use-loader";
import { useSignInRedirect } from "@/components/account/use-sign-in-redirect";
import { Money } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import { NetworkError, ServerError } from "@/lib/api/errors";
import { recurringPort } from "@/lib/data";
import { CLOSED_ACCOUNT_NAME } from "@/lib/data/order-model";
import type { RecurringPastDay, RecurringView, RecurringWrite } from "@/lib/data/ports";
import { getSession, sessionOwner, type Session } from "@/lib/data/session";
import { reasonKey } from "@/lib/order/recurring-orders";
import { DayAt, LONG_LABEL, WindowText, useWeekdayList } from "./parts";
import { WaitingDay, type DayOutcome } from "./waiting-day";

type Notice = { id: string } & (DayOutcome | { kind: "stopped" } | { kind: "failed" });

const STATE_TONES: Record<RecurringPastDay["state"], BadgeTone> = {
  ordered: "success",
  waiting: "warning",
  skipped: "neutral",
  missed: "danger",
};

/** CMD-11: the recurring orders, live ones first, each with the days that wait on top. */
export function RecurringList({ space, inApp = false }: { space: OrderSpace; inApp?: boolean }) {
  const t = useTranslations("recurring.list");
  const { base } = ORDER_SPACES[space];
  const activated = useSearchParams().get("activee") === "1";
  const signInAgain = useSignInRedirect();
  const { state, reload } = useLoader(
    (session) => recurringPort().list(session),
    "recurring-orders",
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [stopping, setStopping] = useState<string | null>(null);
  const busyRef = useRef(false);

  function settled(id: string, outcome: DayOutcome | { kind: "stopped" } | { kind: "failed" }) {
    setNotice({ id, ...outcome });
    reload();
  }

  /** A stop or a skip: they replay by state, so a failure is simply tried again. */
  async function act(
    id: string,
    write: (session: Session) => Promise<RecurringWrite<null>>,
    done: "skipped" | "stopped",
  ) {
    const session = getSession();
    if (busyRef.current || !session) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const result = await write(session);
      if (sessionOwner() !== session.userId) return;
      settled(id, {
        kind: result.status === "ok" ? done : result.status === "conflict" ? "conflict" : "failed",
      });
    } catch (error) {
      if (signInAgain(error)) return;
      if (!(error instanceof NetworkError || error instanceof ServerError)) throw error;
      setNotice({ id, kind: "failed" });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const skip = (id: string, day: string) =>
    void act(id, (session) => recurringPort().skip(session, id, day), "skipped");

  return (
    <div className="flex flex-col gap-4">
      {inApp ? null : (
        <Link
          href={base}
          className="flex items-center gap-1.5 self-start text-sm font-semibold text-orange-dark"
        >
          <Icon name="al" size="sm" />
          {t("back")}
        </Link>
      )}
      {activated && !notice ? <Alert tone="success">{t("created")}</Alert> : null}
      {state.status === "loading" ? (
        <p aria-busy="true" className="text-muted">
          {t("loading")}
        </p>
      ) : state.status === "error" ? (
        <Alert tone="error">
          <span className="flex flex-col items-start gap-2">
            {t("error")}
            <Button variant="secondary" size="sm" onClick={reload}>
              {t("retry")}
            </Button>
          </span>
        </Alert>
      ) : state.data.length === 0 ? (
        <Card className="flex flex-col items-start gap-3">
          <h2 className="text-h4">{t("emptyTitle")}</h2>
          <p className="text-muted">{t("emptyText")}</p>
          <Button as={Link} href={base} size={inApp ? "lg" : undefined}>
            {t("viewOrders")}
          </Button>
        </Card>
      ) : (
        <ul className="flex flex-col gap-4">
          {state.data.map((item) => (
            <li key={item.id}>
              <RecurringCard
                item={item}
                space={space}
                inApp={inApp}
                busy={busy}
                notice={notice?.id === item.id ? notice : null}
                onSkip={(day) => skip(item.id, day)}
                onStop={() => setStopping(item.id)}
                onDone={(outcome) => settled(item.id, outcome)}
              />
            </li>
          ))}
        </ul>
      )}

      <Dialog
        open={stopping !== null}
        onClose={() => setStopping(null)}
        title={t("stopTitle")}
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus>
              {t("cancel")}
            </Button>
            <Button
              type="submit"
              onClick={() => {
                const id = stopping;
                if (id) void act(id, (session) => recurringPort().stop(session, id), "stopped");
              }}
            >
              {t("stopConfirm")}
            </Button>
          </>
        }
      >
        <p>{t("stopText")}</p>
      </Dialog>
    </div>
  );
}

function Outcome({ notice, base }: { notice: Notice; base: string }) {
  const t = useTranslations("recurring");
  if (notice.kind === "ordered")
    return (
      <Alert tone="success">
        <span className="flex flex-col items-start gap-1">
          {t("waiting.done")}
          <Link href={`${base}/${notice.code}`} className="font-semibold underline">
            {t.rich("list.seeOrder", { code: () => <Ltr mono>{notice.code}</Ltr> })}
          </Link>
        </span>
      </Alert>
    );
  const words = {
    skipped: ["success", t("list.skippedDone")],
    stopped: ["success", t("list.stoppedDone")],
    conflict: ["warning", t("list.conflict")],
    failed: ["error", t("list.actionFailed")],
  } as const;
  const [tone, text] = words[notice.kind];
  return <Alert tone={tone}>{text}</Alert>;
}

function RecurringCard({
  item,
  space,
  inApp,
  busy,
  notice,
  onSkip,
  onStop,
  onDone,
}: {
  item: RecurringView;
  space: OrderSpace;
  inApp: boolean;
  busy: boolean;
  notice: Notice | null;
  onSkip: (day: string) => void;
  onStop: () => void;
  onDone: (outcome: DayOutcome) => void;
}) {
  const t = useTranslations("recurring");
  const offers = useTranslations("offers");
  const payments = useTranslations("order.review.payments");
  const account = useTranslations("account");
  const weekdays = useWeekdayList();
  const { base } = ORDER_SPACES[space];
  const name =
    item.recipientName === CLOSED_ACCOUNT_NAME ? account("closedName") : item.recipientName;
  const titleId = `recurring-${item.id}`;
  const row = (term: string, value: ReactNode, testId?: string) => (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{term}</dt>
      <dd className="break-words" data-testid={testId}>
        {value}
      </dd>
    </div>
  );
  return (
    <Card as="article" aria-labelledby={titleId} className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-3">
        <h2 id={titleId} className="min-w-0 text-h4 break-words">
          <bdi>{name}</bdi>
        </h2>
        <Badge tone={item.stopped ? "neutral" : "success"}>
          {item.stopped ? t("list.stopped") : t("list.active")}
        </Badge>
      </div>

      {notice ? <Outcome notice={notice} base={base} /> : null}

      {item.waiting.map((waiting) => (
        <WaitingDay
          key={waiting.day}
          item={item}
          waiting={waiting}
          inApp={inApp}
          skipping={busy}
          onSkip={() => onSkip(waiting.day)}
          onDone={onDone}
        />
      ))}

      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm md:grid-cols-3">
        {row(t("list.days"), weekdays(item.weekdays))}
        {row(t("list.time"), <WindowText start={item.pickupStart} end={item.pickupEnd} />)}
        {item.nextDay
          ? row(t("list.next"), <DayAt startAt={item.nextDay.startAt} />, "next-pickup")
          : null}
        {row(t("list.offer"), offers(`${item.service}.name`))}
        {row(t("list.payment"), payments(`${item.paymentMode}.title`))}
        {row(
          t("list.agreed"),
          <b>
            <Money millimes={item.agreedTotalMillimes} />
          </b>,
          "agreed-total",
        )}
      </dl>

      {item.recentDays.length > 0 ? (
        <div className="flex flex-col gap-2 border-t border-line pt-3">
          <h3 className="text-sm font-semibold">{t("list.recent")}</h3>
          <ul className="flex flex-col gap-2 text-sm">
            {item.recentDays.map((day) => (
              <li key={day.day} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <DayAt startAt={day.startAt} />
                <Badge tone={STATE_TONES[day.state]}>{t(`list.states.${day.state}`)}</Badge>
                {day.trackingNumber ? (
                  <Link
                    href={`${base}/${day.trackingNumber}`}
                    className="font-semibold text-orange-dark"
                  >
                    <Ltr mono>{day.trackingNumber}</Ltr>
                  </Link>
                ) : day.state === "missed" && day.reason ? (
                  <span className="text-muted">{t(`reasons.${reasonKey(day.reason)}`)}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
        <Link
          href={`${base}/${item.trackingNumber}`}
          className="me-auto text-sm font-semibold text-orange-dark"
        >
          {t.rich("list.source", { code: () => <Ltr mono>{item.trackingNumber}</Ltr> })}
        </Link>
        {item.stopped ? null : (
          <div className="flex flex-wrap gap-2 max-sm:w-full max-sm:flex-col">
            {item.nextDay ? (
              <Button
                variant="secondary"
                size={inApp ? "lg" : "sm"}
                className={`${LONG_LABEL} ${inApp ? "min-h-[54px]" : "min-h-9"}`}
                aria-disabled={busy || undefined}
                onClick={() => onSkip(item.nextDay!.day)}
              >
                {t("list.skipNext")}
              </Button>
            ) : null}
            <Button variant="ghost" size={inApp ? "lg" : "sm"} onClick={onStop}>
              {t("list.stop")}
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
