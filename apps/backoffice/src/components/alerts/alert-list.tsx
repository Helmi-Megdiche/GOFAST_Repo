"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Card } from "@fastgo/ui";
import { groupAlerts, stopsAfterAlert, stopsFromGroup } from "@/lib/alert-groups";
import {
  fetchAlerts,
  updateAlert,
  type AlertRefusal,
  type AlertStateFilter,
  type AlertsAnswer,
  type AlertsQuery,
  type StaffAlert,
} from "@/lib/alerts";
import type { ApiClient } from "@/lib/api";
import { isBackofficeRole } from "@fastgo/domain";
import { MoreFooter, usePagedList } from "../list";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useLiveAlerts } from "../live";
import { useSession } from "../session";
import { useAlertCount } from "./alert-count";
import { AlertDays } from "./alert-days";
import { AlertRow, useAlertNames } from "./alert-row";
import { KeepFocus, usePlannedFocus } from "./keep-focus";
import {
  MarkAllDialog,
  StoppedNotice,
  useStoppedSentence,
  type MarkAllResult,
  type MarkAllTarget,
} from "./mark-all";

type Ok = Extract<AlertsAnswer, { status: "ok" }>;
type Problem = AlertRefusal | "unavailable";

/** One tab and kind. The parent gives it a key per query, so another filter starts from the first page. */
export function AlertList({
  state,
  query,
  onGroups,
}: {
  state: AlertStateFilter;
  query: AlertsQuery;
  /** How many groups and single rows the whole list makes; null while more pages exist. */
  onGroups: (count: number | null) => void;
}) {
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
      onGroups={onGroups}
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
  onGroups,
}: {
  state: AlertStateFilter;
  query: AlertsQuery;
  answer: Ok;
  refresh: () => Promise<AlertsAnswer | null>;
  onPage: () => void;
  onGroups: (count: number | null) => void;
}) {
  const t = useTranslations("backoffice.alerts");
  const session = useSession();
  const { client } = session;
  const me = session.state.phase === "ready" ? session.state.me : null;
  const role = me && isBackofficeRole(me.role) ? me.role : null;
  const count = useAlertCount();
  const tray = useLiveAlerts();
  const sentence = useStoppedSentence();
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
  const [marking, setMarking] = useState<MarkAllTarget | null>(null);
  // Why "mark all" stopped, beside what is left of the group.
  const [stopped, setStopped] = useState<{ key: string; text: string } | null>(null);
  // More pages: what was read reaches back to the last alert, so only its day can miss some.
  const days = groupAlerts(items, paged.hasMore ? (paged.items.at(-1)?.created_at ?? null) : null);
  const groups = days.flatMap((d) => d.groups);
  const total = paged.hasMore ? null : groups.length;
  useEffect(() => {
    onGroups(total);
    return () => onGroups(null);
  }, [total, onGroups]);

  const root = useRef<HTMLDivElement>(null);
  const { planned, plan } = usePlannedFocus(root);
  const latest = useRef({ answer, items, days });
  // Counts the actions: a stopped run says nothing if another has started since.
  const acted = useRef(0);
  useEffect(() => {
    latest.current = { answer, items, days };
  });

  const step = async (alert: StaffAlert) => {
    const handled = alert.state === "open";
    acted.current++;
    setBusy((set) => new Set(set).add(alert.id));
    setProblems(({ [alert.id]: _, ...rest }) => rest);
    setSaid("");
    setStopped(null);
    const done = await updateAlert(client, alert.id, handled);
    setBusy((set) => new Set([...set].filter((id) => id !== alert.id)));
    if (done.status === "unauthorized") return session.reload();
    // The row as it now is (null: gone) shows at once; the focus moves on if the row leaves.
    const show = (next: StaffAlert | null) => {
      const now = latest.current;
      const stays = next !== null && state === "all";
      plan([...(stays ? [{ alert: alert.id }] : []), ...stopsAfterAlert(now.days, alert.id)]);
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

  const marked = async ({ target, changed: done, done: ids, failure }: MarkAllResult) => {
    setMarking(null);
    if (failure?.status === "unauthorized") return session.reload();
    const now = latest.current;
    plan([...stopsFromGroup(now.days, target.key), ...target.after]);
    setChanged((c) => ({
      base: now.answer,
      alerts: { ...(c.base === now.answer ? c.alerts : {}), ...done },
    }));
    ids.forEach((id) => tray.dismiss(id));
    count.refresh();
    if (!failure) {
      setSaid(t("group.done", { count: ids.length }));
      void refresh();
      return;
    }
    // A lost answer may still have been saved: no number before the list is read again.
    const mine = ++acted.current;
    const fresh = await refresh();
    if (mine !== acted.current) return;
    const { stopped: why, text } = sentence(
      { target, done: ids, failure },
      fresh?.status === "ok" ? fresh : null,
      query.state === "open",
    );
    if (why) setStopped({ key: target.key, text });
    setSaid(text);
  };

  const row = (alert: StaffAlert) => (
    <AlertRow
      key={alert.id}
      alert={alert}
      name={names.get(alert.id) ?? ""}
      role={role}
      busy={busy.has(alert.id)}
      problem={problems[alert.id]}
      onStep={() => void step(alert)}
    />
  );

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
      {stopped && !groups.some((g) => g.key === stopped.key) ? (
        <StoppedNotice text={stopped.text} />
      ) : null}
      <KeepFocus planned={planned}>
        {items.length === 0 ? (
          <Card>
            <p className="text-muted">{t(`empty.${state}`)}</p>
          </Card>
        ) : (
          <AlertDays
            days={days}
            role={role}
            row={row}
            notice={(key) => (stopped?.key === key ? <StoppedNotice text={stopped.text} /> : null)}
            onMarkAll={(target) => {
              acted.current++;
              setStopped(null);
              setSaid("");
              setMarking({ ...target, after: stopsFromGroup(days, target.key) });
            }}
          />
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
      </KeepFocus>
      <MarkAllDialog
        target={marking}
        onClose={() => {
          setMarking(null);
          // The dialog gives the focus back to its button: not when a live read removed the group meanwhile.
          if (marking && !groups.some((g) => g.key === marking.key && g.items.length > 1))
            plan([...stopsFromGroup(days, marking.key), ...marking.after]);
        }}
        onDone={(result) => void marked(result)}
      />
    </div>
  );
}
