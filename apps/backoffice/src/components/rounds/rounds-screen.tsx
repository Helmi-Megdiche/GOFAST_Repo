"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input, PageHeader } from "@fastgo/ui";
import { hasAccess, isBackofficeRole } from "@fastgo/domain";
import { todayTunis } from "@/lib/dates";
import {
  addedStops,
  isRecurringView,
  preparedDraft,
  type DueRecurringRound,
  type RecurringRound,
} from "@/lib/recurring-rounds";
import {
  cancelRound,
  fetchRound,
  fetchRounds,
  fromRoundStop,
  parseRoundsView,
  roundsSearch,
  shiftDay,
  tunisDay,
  type Round,
  type EditorStop,
  type RoundRefusal,
  type RoundsView,
} from "@/lib/rounds";
import { ConfirmDialog } from "../confirm-dialog";
import { DateOnly, DateTime } from "../format";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { GiveDialog, type Attempts } from "./give-dialog";
import { DayColumn } from "./day-column";
import { RecurringRoundForm } from "./recurring-form";
import { RecurringList } from "./recurring-manage";
import { RoundEditor, type Prefill } from "./round-editor";
import { RoundStops } from "./round-stops";
import { useAddressFilters } from "../use-address-filters";

type Notice = { tone: "success" | "warning" | "error"; text: string };
type Editing = { round: Round | null; prefill?: Prefill; added?: EditorStop[]; left?: number };
const LIVE = ["order.status", "mission.status"] as const;

/**
 * A07 (BO-15, DR07, DR08): the rounds of one day and the stops of the chosen one. The address is the source of truth (day, round). Every
 * role of DR07 reads; the DR08 roles create, reorder, give and delete. A round of a past day is read-only.
 */
export function RoundsScreen() {
  const t = useTranslations("backoffice.rounds");
  const nav = useTranslations("backoffice.nav.items");
  const { state } = useSession();
  const role =
    state.phase === "ready" && state.me && isBackofficeRole(state.me.role) ? state.me.role : null;
  const canAct = role !== null && hasAccess(role, ["DR08"]);

  const search = useSearchParams().toString();
  const [view, move, current] = useAddressFilters(
    {
      ...parseRoundsView(new URLSearchParams(search)),
      recurring: isRecurringView(new URLSearchParams(search)),
    },
    (next) =>
      [roundsSearch(next), next.recurring ? "vue=recurrentes" : ""].filter(Boolean).join("&"),
  );
  const go = ({ day, round }: RoundsView, recurring = false) => move({ day, round, recurring });
  const managing = view.recurring;

  const [attempts] = useState<Attempts>(() => new Map());
  // Both reads run again after a write by changing their key.
  const [version, setVersion] = useState(0);
  const list = useRead((c) => fetchRounds(c, view.day), `rounds:${view.day}:${version}`, LIVE);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [recurringForm, setRecurringForm] = useState<{ item: RecurringRound | null } | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const { client, reload: reloadSession } = useSession();
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  // A round was just chosen: the focus goes to its stops (below the list on a phone).
  const [chosen, setChosen] = useState<string | null>(null);

  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  const reload = () => setVersion((n) => n + 1);
  const stale = (refusal: RoundRefusal) => {
    setEditing(null);
    setRecurringForm(null);
    setNotice({ tone: "error", text: t(`refusals.${refusal}`) });
    reload();
  };
  // Back left the management view: its form is gone.
  if (recurringForm && !managing) setRecurringForm(null);

  const prepare = (due: DueRecurringRound) => {
    const { left, ...draft } = preparedDraft(due);
    setNotice(null);
    setEditing({
      round: null,
      prefill: { ...draft, recurringRoundId: due.recurring_round_id },
      left,
    });
  };
  /** The round is read first: the late orders go after its stops as they are now. */
  const addLate = async (due: DueRecurringRound) => {
    if (due.round_id === null) return;
    setNotice(null);
    setOpening(due.recurring_round_id);
    const from = window.location.search;
    const answer = await fetchRound(client, due.round_id);
    setOpening(null);
    // The person went to another day or view meanwhile: nothing opens over it.
    if (window.location.search !== from) return;
    if (answer.status === "unauthorized") return reloadSession();
    if (answer.status === "notFound") return stale("notFound");
    if (answer.status !== "ok")
      return setNotice({ tone: "error", text: t("recurring.due.readError") });
    if (!answer.item.editable) return stale("roundOver");
    const more = addedStops(answer.item.stops.map(fromRoundStop), due);
    setEditing((now) => now ?? { round: answer.item, added: more.stops, left: more.left });
  };

  if (list.answer?.status === "forbidden") return <ForbiddenPage />;

  return (
    <>
      <PageHeader
        title={nav("tournees")}
        actions={
          editing || recurringForm ? null : (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                onClick={() => {
                  setNotice(null);
                  go({ ...view, round: null }, !managing);
                }}
              >
                {t(managing ? "recurring.back" : "recurring.button")}
              </Button>
              {canAct ? (
                <Button
                  onClick={() => {
                    setNotice(null);
                    if (managing) setRecurringForm({ item: null });
                    else setEditing({ round: null });
                  }}
                >
                  {t(managing ? "recurring.create" : "create")}
                </Button>
              ) : null}
            </div>
          )
        }
      />
      <div
        ref={noticeRef}
        tabIndex={-1}
        aria-live="polite"
        className="outline-offset-2 focus-visible:outline-2"
      >
        {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      </div>
      {role && !canAct ? <p className="text-sm text-muted">{t("agentNote")}</p> : null}
      {editing ? (
        <RoundEditor
          round={editing.round}
          day={view.day}
          prefill={editing.prefill}
          added={editing.added}
          left={editing.left}
          onClose={() => {
            // A create with no answer may have been done: the list is read again.
            setEditing(null);
            reload();
          }}
          onSaved={(round) => {
            setEditing(null);
            setNotice({
              tone: "success",
              text: t(`result.${editing.round ? "saved" : "created"}`),
            });
            reload();
            go({ day: tunisDay(round.start_at), round: round.id });
          }}
          onStale={stale}
        />
      ) : managing ? (
        recurringForm ? (
          <RecurringRoundForm
            item={recurringForm.item}
            onClose={() => {
              // A create with no answer may have been done: the list is read again.
              setRecurringForm(null);
              reload();
            }}
            onSaved={() => {
              setNotice({
                tone: "success",
                text: t(`recurring.result.${recurringForm.item ? "saved" : "created"}`),
              });
              setRecurringForm(null);
              reload();
            }}
            onStale={stale}
          />
        ) : (
          <RecurringList
            version={version}
            canAct={canAct}
            onEdit={(item) => {
              setNotice(null);
              setRecurringForm({ item });
            }}
            onStopped={() => {
              setNotice({ tone: "success", text: t("recurring.result.stopped") });
              reload();
            }}
            onGone={stale}
          />
        )
      ) : (
        <>
          <DayFilter
            day={view.day}
            onChange={(day) => {
              setNotice(null);
              go({ day, round: null });
            }}
          />
          <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,3fr)]">
            <DayColumn
              day={view.day}
              version={version}
              live={LIVE}
              list={list.answer}
              onRetry={list.reload}
              selected={view.round}
              onSelect={(id) => {
                setNotice(null);
                setChosen(id);
                go({ ...view, round: id });
              }}
              canAct={canAct}
              opening={opening}
              onPrepare={prepare}
              onAdd={(due) => void addLate(due)}
            />
            {view.round ? (
              <Detail
                key={`${view.round}:${version}`}
                id={view.round}
                canAct={canAct}
                focus={chosen === view.round}
                onFocused={() => setChosen(null)}
                onEdit={(round) => {
                  setNotice(null);
                  setEditing({ round });
                }}
                onNotice={setNotice}
                onStale={stale}
                onRemoved={() => {
                  setNotice({ tone: "success", text: t("result.removed") });
                  reload();
                  go({ day: current().day, round: null });
                }}
                onGiven={(name, waiting) => {
                  setNotice(
                    waiting === 0
                      ? { tone: "success", text: t("result.given", { name }) }
                      : {
                          tone: "warning",
                          text:
                            waiting === null
                              ? t("result.givenUnread", { name })
                              : t("result.givenStillWaiting", { name, count: waiting }),
                        },
                  );
                  reload();
                }}
                attempts={attempts}
              />
            ) : (
              <p className="text-muted">{t("list.prompt")}</p>
            )}
          </div>
        </>
      )}
    </>
  );
}

function DayFilter({ day, onChange }: { day: string; onChange: (day: string) => void }) {
  const t = useTranslations("backoffice.rounds.day");
  return (
    // On a phone: the day on its own line, the two buttons under it.
    <Card className="grid grid-cols-2 items-end gap-2 sm:flex sm:flex-wrap">
      <Button
        variant="ghost"
        className="order-2 sm:order-none"
        onClick={() => onChange(shiftDay(day, -1))}
      >
        {t("previous")}
      </Button>
      <Field label={t("label")} className="col-span-2">
        <Input type="date" value={day} onChange={(e) => onChange(e.target.value || todayTunis())} />
      </Field>
      <Button
        variant="ghost"
        className="order-3 sm:order-none"
        onClick={() => onChange(shiftDay(day, 1))}
      >
        {t("next")}
      </Button>
      <p className="order-4 col-span-2 text-sm text-muted sm:ms-auto sm:self-center">
        <DateOnly value={day} />
      </p>
    </Card>
  );
}

function Detail({
  id,
  canAct,
  focus,
  attempts,
  onFocused,
  onEdit,
  onNotice,
  onStale,
  onRemoved,
  onGiven,
}: {
  id: string;
  canAct: boolean;
  focus: boolean;
  attempts: Attempts;
  onFocused: () => void;
  onEdit: (round: Round) => void;
  onNotice: (notice: Notice | null) => void;
  onStale: (refusal: RoundRefusal) => void;
  onRemoved: () => void;
  /** `waiting`: stops the give did not cover, counted after a re-sent give only; null when they could not be read. */
  onGiven: (name: string, waiting: number | null) => void;
}) {
  const t = useTranslations("backoffice.rounds");
  const d = useTranslations("backoffice.rounds.detail");
  const { answer, reload } = useRead((c) => fetchRound(c, id), `round:${id}`, LIVE);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [giving, setGiving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { client, reload: reloadSession } = useSession();
  const round = answer?.status === "ok" ? answer.item : null;

  useEffect(() => {
    if (focus && round) {
      headingRef.current?.focus();
      onFocused();
    }
  }, [focus, round, onFocused]);

  if (answer === null) return <Loading>{d("loading")}</Loading>;
  if (answer.status === "notFound") return <p className="text-muted">{d("notFound")}</p>;
  if (!round) return <ReadError message={d("error")} retry={t("retry")} onRetry={reload} />;

  const waiting = round.stops.some((s) => s.state === "waiting");
  // A round is given on its own day only: before it, a sentence says when.
  const early = tunisDay(round.start_at) > todayTunis();
  const given = round.stops.some((s) => s.state !== "waiting" && s.state !== "gone");
  const write = canAct && round.editable;

  // #537: a re-sent give replays the first success, which does not cover a stop added since: the round is read again.
  const afterGive = async (name: string, resent: boolean) => {
    let left: number | null = 0;
    if (resent) {
      const read = await fetchRound(client, round.id);
      // RV-35: no count from the copy on screen, which is older than the give.
      left =
        read.status === "ok" ? read.item.stops.filter((s) => s.state === "waiting").length : null;
    }
    onGiven(`\u2068${name}\u2069`, left);
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    const result = await cancelRound(client, round.id);
    setBusy(false);
    if (result.status === "unauthorized") return reloadSession();
    if (result.status === "ok") {
      setRemoving(false);
      return onRemoved();
    }
    if (result.refusal === "unavailable" || result.refusal === "busy")
      return setError(t(`refusals.${result.refusal}`));
    setRemoving(false);
    onStale(result.refusal);
  };

  return (
    <Card as="section" aria-labelledby="round-detail" className="flex min-w-0 flex-col gap-4">
      <h2 id="round-detail" ref={headingRef} tabIndex={-1} className="text-h4">
        {d.rich("title", { name: () => <bdi>{round.name}</bdi> })}
      </h2>
      {!round.editable ? <p className="text-sm text-muted">{d("readOnly")}</p> : null}
      <RoundStops round={round} />
      {write ? (
        <div className="flex flex-col gap-2">
          {waiting && early ? (
            <p className="text-sm text-muted">
              {d.rich("giveFrom", {
                date: () => <DateTime value={round.start_at} style="date" />,
              })}
            </p>
          ) : null}
          {waiting && !early ? (
            <Button
              onClick={() => {
                onNotice(null);
                setGiving(true);
              }}
            >
              {d("give")}
            </Button>
          ) : null}
          <Button variant="secondary" onClick={() => onEdit(round)}>
            {d("reorder")}
          </Button>
          {!given ? (
            <Button
              variant="danger"
              onClick={() => {
                onNotice(null);
                setError(null);
                setRemoving(true);
              }}
            >
              {d("remove")}
            </Button>
          ) : null}
        </div>
      ) : null}
      <GiveDialog
        round={round}
        open={giving}
        attempts={attempts}
        onClose={() => setGiving(false)}
        onGiven={(driver, resent) => {
          setGiving(false);
          void afterGive(driver.name, resent);
        }}
        onStale={(refusal) => {
          setGiving(false);
          onStale(refusal);
        }}
      />
      <ConfirmDialog
        destructive
        open={removing}
        title={t("remove.title")}
        confirm={t("remove.confirm")}
        cancel={t("remove.keep")}
        sending={t("remove.sending")}
        busy={busy}
        error={error}
        onConfirm={() => void remove()}
        onClose={() => setRemoving(false)}
      >
        <p>{t("remove.text")}</p>
      </ConfirmDialog>
    </Card>
  );
}
