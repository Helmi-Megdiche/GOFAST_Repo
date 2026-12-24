import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { Alert, Button, cn, Icon, Ltr, type IconName } from "@fastgo/ui";
import { DateTime } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { ordersPort } from "@/lib/data";
import type { NewsItem, NewsStatus } from "@/lib/data/news";
import { sessionMark, type Session } from "@/lib/data/session";
import { useSession } from "@/lib/data/use-session";
import { SCREEN, ScreenHeader } from "~/components/screen-header";
import { appPush, type PushView } from "~/lib/push";

/** AC16: the phone's notifications, then what happened to the orders. */
export function NotificationsScreen() {
  const t = useTranslations("push");
  const session = useSession();
  return (
    <div className={SCREEN}>
      <ScreenHeader title={t("metaTitle")} />
      {session ? (
        // Keyed: another person starts from nothing.
        <main id="main" key={session.accountId} className="flex flex-col pb-6">
          <Switch />
          <News session={session} />
        </main>
      ) : null}
    </div>
  );
}

function Switch() {
  const t = useTranslations("push");
  const retry = useTranslations("order.service");
  const [view, setView] = useState<PushView | "loading" | "error">("loading");
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const alive = useRef(true);

  const read = useCallback(async () => {
    const mark = sessionMark();
    const next = await appPush()
      .read()
      .catch(() => "error" as const);
    if (alive.current && sessionMark() === mark) setView(next);
  }, []);

  useEffect(() => {
    alive.current = true;
    void read();
    // Back from Android's settings, where a block is lifted.
    const back = () => {
      if (document.visibilityState === "visible" && !running.current) void read();
    };
    document.addEventListener("visibilitychange", back);
    return () => {
      alive.current = false;
      document.removeEventListener("visibilitychange", back);
    };
  }, [read]);

  async function toggle() {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailed(false);
    const mark = sessionMark();
    let next: PushView | "failed";
    if (view === "on") {
      await appPush().turnOff();
      next = "idle";
    } else next = await appPush().turnOn(t("metaTitle"));
    running.current = false;
    if (!alive.current || sessionMark() !== mark) return;
    setBusy(false);
    if (next === "failed") setFailed(true);
    else setView(next);
  }

  return (
    <section className="flex flex-col gap-3 border-b border-line px-4 py-3">
      {view === "idle" || view === "on" ? (
        <button
          type="button"
          role="switch"
          aria-checked={view === "on"}
          aria-disabled={busy || undefined}
          onClick={() => void toggle()}
          className="flex min-h-12 cursor-pointer items-center justify-between gap-3 text-start text-sm font-semibold text-ink"
        >
          <span>{t("profileLink")}</span>
          <span
            aria-hidden="true"
            className={cn(
              "flex h-7 w-12 flex-none items-center rounded-full border-2 px-0.5",
              view === "on" ? "justify-end border-solid bg-solid" : "justify-start border-muted",
            )}
          >
            <span
              className={cn("size-5 rounded-full", view === "on" ? "bg-surface" : "bg-muted")}
            />
          </span>
        </button>
      ) : null}
      {view === "loading" ? <p role="status">{t("loading")}</p> : null}
      {view === "on" ? <p role="status">{t("on")}</p> : null}
      {view === "blocked" ? <p role="status">{t("blocked")}</p> : null}
      {view === "unavailable" ? <p role="status">{t("unavailable")}</p> : null}
      {failed || view === "error" ? <Alert tone="error">{t("failed")}</Alert> : null}
      {view === "error" ? (
        <Button
          variant="secondary"
          className="min-h-12"
          onClick={() => {
            setView("loading");
            void read();
          }}
        >
          {retry("retry")}
        </Button>
      ) : null}
      <p className="text-sm text-muted">{t("smsNote")}</p>
    </section>
  );
}

const ICON: Record<NewsStatus, IconName> = {
  confirmed: "check",
  picked_up: "box",
  in_transit: "truck",
  delivered: "check",
  partially_delivered: "check",
  pickup_failed: "warn",
  returned: "x",
  lost: "warn",
  canceled: "x",
};

function News({ session }: { session: Session }) {
  const t = useTranslations("clientApp.notifications");
  const words = useTranslations();
  const [attempt, setAttempt] = useState(0);
  const [items, setItems] = useState<NewsItem[] | "failed" | null>(null);
  useEffect(() => {
    let gone = false;
    const mark = sessionMark();
    const show = (next: NewsItem[] | "failed") => {
      if (!gone && sessionMark() === mark) setItems(next);
    };
    ordersPort()
      .listNews(session)
      .then(show, () => show("failed"));
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one read per person and retry
  }, [attempt]);

  const title: Record<NewsStatus, string> = {
    confirmed: t("confirmed"),
    picked_up: t("pickedUp"),
    in_transit: t("inTransit"),
    delivered: words("apiPush.delivered.title"),
    partially_delivered: words("apiPush.partiallyDelivered.title"),
    pickup_failed: t("pickupFailed"),
    returned: t("returned"),
    lost: words("orders.status.lost"),
    canceled: t("canceled"),
  };

  if (items === null)
    return (
      <p role="status" className="px-4 py-4">
        {words("push.loading")}
      </p>
    );
  if (items === "failed")
    return (
      <div className="flex flex-col items-start gap-2 px-4 py-4">
        <p role="alert" className="text-sm text-muted">
          {words("clientApp.home.failed")}
        </p>
        <Button
          variant="secondary"
          className="min-h-12"
          onClick={() => {
            setItems(null);
            setAttempt((n) => n + 1);
          }}
        >
          {words("order.service.retry")}
        </Button>
      </div>
    );
  if (items.length === 0) return <p className="px-4 py-4 text-muted">{t("empty")}</p>;
  return (
    <ul className="flex flex-col">
      {items.map((item) => (
        <li key={`${item.code}-${item.status}-${item.atUtc}`}>
          <Link
            href={`/compte/commandes/${item.code}`}
            className="flex min-h-16 items-center gap-3 border-b border-line px-4 py-2 text-ink no-underline"
          >
            <span className="flex size-10 flex-none items-center justify-center rounded-full bg-fill-subtle">
              <Icon name={ICON[item.status]} />
            </span>
            <span className="flex min-w-0 flex-col">
              <span className="text-sm font-semibold">{title[item.status]}</span>
              <span className="flex flex-wrap gap-x-3 text-xs text-muted">
                <Ltr mono>{item.code}</Ltr>
                <DateTime value={item.atUtc} />
              </span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
