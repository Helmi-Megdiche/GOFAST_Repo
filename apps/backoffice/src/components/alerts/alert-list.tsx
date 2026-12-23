"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Card } from "@fastgo/ui";
import {
  fetchAlerts,
  groupByDay,
  updateAlert,
  type AlertRefusal,
  type AlertStateFilter,
  type AlertsAnswer,
  type AlertsQuery,
  type StaffAlert,
} from "@/lib/alerts";
import type { ApiClient } from "@/lib/api";
import { isBackofficeRole } from "@fastgo/domain";
import { DateOnly } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useLiveAlerts } from "../live";
import { useSession } from "../session";
import { useAlertCount } from "./alert-count";
import { AlertRow, useAlertNames } from "./alert-row";

type Ok = Extract<AlertsAnswer, { status: "ok" }>;
type Problem = AlertRefusal | "unavailable";

/** One tab and kind. The parent gives it a key per query, so another filter starts from the first page. */
export function AlertList({ state, query }: { state: AlertStateFilter; query: AlertsQuery }) {
  const t = useTranslations("backoffice.alerts");
  // How many pages are on screen: a quiet read (a live event) reads as many again, so "load more" is not undone.
  const pages = useRef(1);
  const { answer, reload, refresh } = useRead(
    async (client: ApiClient): Promise<AlertsAnswer> => {
      let all = await fetchAlerts(client, query);
      for (let read = 1; read < pages.current && all.status === "ok" && all.nextCursor; read++) {
        const next: AlertsAnswer = await fetchAlerts(client, query, all.nextCursor);
        if (next.status !== "ok") return next;
        all = { ...next, items: [...all.items, ...next.items] };
      }
      return all;
    },
    `alerts:${JSON.stringify(query)}`,
    ["alert.created", "alert.updated"],
  );
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />;
  return (
    <Loaded
      state={state}
      query={query}
      answer={answer}
      refresh={refresh}
      onPage={() => {
        pages.current += 1;
      }}
    />
  );
}

function Loaded({
  state,
  query,
  answer,
  refresh,
  onPage,
}: {
  state: AlertStateFilter;
  query: AlertsQuery;
  answer: Ok;
  refresh: () => void;
  onPage: () => void;
}) {
  const t = useTranslations("backoffice.alerts");
  const session = useSession();
  const { client } = session;
  const me = session.state.phase === "ready" ? session.state.me : null;
  const role = me && isBackofficeRole(me.role) ? me.role : null;
  const count = useAlertCount();
  const tray = useLiveAlerts();
  const paged = usePagedList(answer, async (api, cursor) => {
    const page = await fetchAlerts(api, query, cursor);
    if (page.status === "ok") onPage();
    return page;
  });

  // What this person changed shows at once, on top of the answer it was made on; the next read replaces it.
  const [changed, setChanged] = useState<{ base: Ok; alerts: Record<string, StaffAlert | null> }>({
    base: answer,
    alerts: {},
  });
  const own = changed.base === answer ? changed.alerts : {};
  const items = paged.items
    .map((a) => (a.id in own ? own[a.id] : a))
    .filter((a): a is StaffAlert => !!a && (state === "all" || a.state === state));
  const names = useAlertNames(items);

  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [problems, setProblems] = useState<Record<string, Problem>>({});
  const [said, setSaid] = useState("");
  // Where the focus goes once the list has changed: the first of these rows that has a button, else the heading.
  const focus = useRef<string[] | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef({ answer, items });
  useEffect(() => {
    latest.current = { answer, items };
  });

  useEffect(() => {
    if (!focus.current) return;
    const button = focus.current
      .map((id) => root.current?.querySelector<HTMLElement>(`[data-alert="${id}"] button`))
      .find((b) => b);
    const heading = document.querySelector<HTMLElement>("main h1");
    heading?.setAttribute("tabindex", "-1");
    (button ?? heading)?.focus();
    focus.current = null;
  }, [changed, problems]);

  const step = async (alert: StaffAlert) => {
    const handled = alert.state === "open";
    setBusy((set) => new Set(set).add(alert.id));
    setProblems(({ [alert.id]: _, ...rest }) => rest);
    setSaid("");
    const done = await updateAlert(client, alert.id, handled);
    setBusy((set) => new Set([...set].filter((id) => id !== alert.id)));
    if (done.status === "unauthorized") return session.reload();
    // The row as it now is (null: it no longer exists), shown at once; the focus moves on if the row leaves the list.
    const show = (next: StaffAlert | null) => {
      const now = latest.current;
      const at = now.items.findIndex((a) => a.id === alert.id);
      const stays = next !== null && state === "all";
      focus.current = now.items.slice(stays ? at : at + 1).map((a) => a.id);
      setChanged((c) => ({
        base: now.answer,
        alerts: { ...(c.base === now.answer ? c.alerts : {}), [alert.id]: next },
      }));
    };
    if (done.status === "ok") {
      show(done.item);
      setSaid(t(handled ? "done.handled" : "done.reopened"));
      if (handled) tray.dismiss(alert.id);
    } else {
      const problem = done.status === "refused" ? done.refusal : "unavailable";
      setProblems((p) => ({ ...p, [alert.id]: problem }));
      if (problem === "gone") show(null);
      else if (problem !== "settled") return;
      setSaid(t(`problem.${problem}`));
    }
    refresh();
    count.refresh();
  };

  // A refusal whose row left with the new read is still said on screen.
  const lost = [
    ...new Set(
      Object.entries(problems)
        .filter(([id]) => !items.some((a) => a.id === id))
        .map(([, problem]) => problem),
    ),
  ];
  return (
    <div ref={root} className="flex flex-col gap-6">
      <p role="status" className="sr-only">
        {said}
      </p>
      {lost.map((problem) => (
        <Alert key={problem} tone="warning">
          {t(`problem.${problem}`)}
        </Alert>
      ))}
      {items.length === 0 ? (
        <Card>
          <p className="text-muted">{t(`empty.${state}`)}</p>
        </Card>
      ) : (
        groupByDay(items).map((group) => (
          <section
            key={group.day}
            aria-labelledby={`day-${group.day}`}
            className="flex flex-col gap-2"
          >
            <h2 id={`day-${group.day}`} className="text-sm font-semibold text-muted">
              {group.label === "date" ? <DateOnly value={group.day} /> : t(group.label)}
            </h2>
            <Card flush>
              <ul className="divide-y divide-line">
                {group.items.map((alert) => (
                  <AlertRow
                    key={alert.id}
                    alert={alert}
                    name={names.get(alert.id) ?? ""}
                    role={role}
                    busy={busy.has(alert.id)}
                    problem={problems[alert.id]}
                    onStep={() => void step(alert)}
                  />
                ))}
              </ul>
            </Card>
          </section>
        ))
      )}
      {paged.hasMore ? (
        <Card flush className="[&>div]:border-t-0">
          <MoreFooter
            count={items.length}
            hasMore={paged.hasMore}
            busy={paged.busy}
            failed={paged.failed}
            onMore={() => void paged.more()}
          />
        </Card>
      ) : null}
    </div>
  );
}
