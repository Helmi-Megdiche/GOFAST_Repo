"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Icon, Input, Ltr } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { todayTunis } from "@/lib/dates";
import {
  createRound,
  dropsKey,
  fromRoundStop,
  isStarted,
  move,
  NAME_MAX,
  positionOf,
  startInstant,
  stopKey,
  suggestOrder,
  tunisClock,
  tunisDay,
  updateRound,
  type EditorStop,
  type Round,
  type RoundRefusal,
  type RoundWrite,
} from "@/lib/rounds";
import { ConfirmDialog } from "../confirm-dialog";
import { useSession } from "../session";
import { useLeaveGuard } from "../zones/use-leave-guard";
import { AddStops } from "./add-stops";
import { useStopRefusal } from "./stop-refusal";

/** Refusals after which what is on screen is wrong: the editor closes and the round is read again. */
const STALE: RoundRefusal[] = ["roundChanged", "roundOver", "stopStarted", "notFound"];

type Draft = { name: string; date: string; time: string; stops: EditorStop[] };

/** GES-09: a new round made from a recurring round: what it opens with, on a day that cannot change. */
export type Prefill = Draft & { recurringRoundId: string };

/** A07: the same form creates a round and changes one. The stops are moved with buttons, so a keyboard can do it. */
export function RoundEditor({
  round,
  day,
  prefill,
  added,
  left = 0,
  onClose,
  onSaved,
  onStale,
}: {
  round: Round | null;
  /** The day on screen: a new round starts on it, or today when it is past. */
  day: string;
  prefill?: Prefill;
  /** GES-09: late orders put after the stops of `round`, not saved yet. */
  added?: EditorStop[];
  /** GES-09: the waiting orders that do not fit. */
  left?: number;
  onClose: () => void;
  onSaved: (round: Round) => void;
  onStale: (refusal: RoundRefusal) => void;
}) {
  const t = useTranslations("backoffice.rounds");
  const e = useTranslations("backoffice.rounds.editor");
  const recurring = useTranslations("backoffice.rounds.recurring.editor");
  const { client, reload: reloadSession, signOut } = useSession();
  const router = useRouter();
  const [initial] = useState<Draft>(() => {
    const today = todayTunis();
    return round
      ? {
          name: round.name,
          date: tunisDay(round.start_at),
          time: tunisClock(round.start_at),
          stops: round.stops.map(fromRoundStop),
        }
      : prefill
        ? { name: prefill.name, date: prefill.date, time: prefill.time, stops: prefill.stops }
        : { name: "", date: day < today ? today : day, time: "", stops: [] };
  });
  // The late orders are changes to the round: `initial` stays what is saved.
  const [draft, setDraft] = useState<Draft>(() =>
    added ? { ...initial, stops: [...initial.stops, ...added] } : initial,
  );
  const [checked, setChecked] = useState(false);
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<{ refusal: RoundRefusal; stop: number | null } | null>(
    null,
  );
  // RV-39: a create with no final answer keeps its key and its body; the form is locked until it is sent again.
  const [attempt, setAttempt] = useState<{ key: string; body: RoundWrite } | null>(null);
  const [live, setLive] = useState("");
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const listRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  // Where the focus goes after a move: the same button of the stop that moved.
  const refocus = useRef<string | null>(null);
  const listBody = useRef<HTMLOListElement>(null);
  const stopRefusal = useStopRefusal();

  useEffect(() => titleRef.current?.focus(), []);
  useEffect(() => {
    if (refocus.current === null) return;
    // The shared Button takes no ref: the list finds its button by name.
    listBody.current?.querySelector<HTMLElement>(`[data-move="${refocus.current}"]`)?.focus();
    refocus.current = null;
  }, [draft.stops]);
  useEffect(() => {
    if (refusal) alertRef.current?.focus();
  }, [refusal]);

  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  useLeaveGuard(
    dirty,
    (go) => setLeaving(() => go),
    () =>
      void signOut().then((done) => {
        if (done) router.replace("/connexion");
      }),
  );

  const locked = sending || attempt !== null;
  // GES-09: the round of a recurring round stays on its day.
  const fixedDay = prefill !== undefined || (round?.recurring_round_id ?? null) !== null;
  const change = (next: Partial<Draft>) => {
    setRefusal(null);
    setDraft((d) => ({ ...d, ...next }));
  };
  const setStops = (stops: EditorStop[]) => change({ stops });
  const count = draft.stops.length;

  const moveStop = (index: number, by: -1 | 1) => {
    const to = index + by;
    if (to < 0 || to >= count) return;
    refocus.current = `${by < 0 ? "up" : "down"}:${stopKey(draft.stops[index]!)}`;
    setStops(move(draft.stops, index, to));
    setLive(e("moved", { position: to + 1, total: count }));
  };
  const take = (index: number) => {
    setStops(draft.stops.filter((_, i) => i !== index));
    setLive(e("taken"));
    listRef.current?.focus();
  };
  const add = (stop: EditorStop) => {
    setStops([...draft.stops, stop]);
    setLive(e("added", { position: count + 1, total: count + 1 }));
    listRef.current?.focus();
  };

  const missing = {
    name: !draft.name.trim(),
    date: !draft.date,
    time: !draft.time,
    stops: count === 0,
  };

  const send = async () => {
    if (sending) return;
    setChecked(true);
    if (!attempt && Object.values(missing).some(Boolean)) return;
    const body: RoundWrite = attempt?.body ?? {
      name: draft.name.trim(),
      start_at: startInstant(draft.date, draft.time),
      stops: draft.stops.map((s) => ({ order_id: s.order_id, leg: s.leg })),
      ...(prefill ? { recurring_round_id: prefill.recurringRoundId } : {}),
    };
    const key = attempt?.key ?? crypto.randomUUID();
    if (!round && !attempt) setAttempt({ key, body });
    setRefusal(null);
    setSending(true);
    const result = round
      ? await updateRound(client, round.id, body, round.revision)
      : await createRound(client, key, body);
    setSending(false);
    if (result.status === "unauthorized") {
      reloadSession();
      return;
    }
    if (result.status === "ok") {
      onSaved(result.round!);
      return;
    }
    if (!round && dropsKey(result)) setAttempt(null);
    // GES-09: stopped, moved to other days, or made by a colleague: the day is read again.
    const gone = result.refusal === "notDue" || result.refusal === "alreadyMade";
    if (gone || (round && STALE.includes(result.refusal))) {
      onStale(result.refusal);
      return;
    }
    setRefusal({ refusal: result.refusal, stop: result.stop });
  };

  const refusedStop = refusal?.stop != null ? draft.stops[refusal.stop] : undefined;

  return (
    <>
      <h2 ref={titleRef} tabIndex={-1} className="text-h4 focus-visible:outline-2">
        {round ? e.rich("titleEdit", { name: () => <bdi>{round.name}</bdi> }) : e("titleNew")}
      </h2>
      {left > 0 ? (
        <Alert tone="warning">
          {recurring.rich("left", { count: left, n: (chunks) => <Ltr>{chunks}</Ltr> })}
        </Alert>
      ) : null}
      <p className="sr-only" aria-live="polite">
        {live}
      </p>
      <div ref={alertRef} tabIndex={-1}>
        {refusal ? (
          <Alert tone="error">
            {refusedStop && refusal.stop !== null
              ? stopRefusal(
                  refusedStop.tracking_number,
                  positionOf(draft.stops, refusal.stop),
                  refusal.refusal,
                )
              : t(`refusals.${refusal.refusal}`)}
          </Alert>
        ) : null}
      </div>
      <Card className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <Field
          label={e("name")}
          hint={e("nameHint")}
          error={checked && missing.name ? e("nameRequired") : undefined}
          required
        >
          <Input
            value={draft.name}
            maxLength={NAME_MAX}
            disabled={locked}
            onChange={(event) => change({ name: event.target.value })}
          />
        </Field>
        <Field
          label={e("date")}
          hint={fixedDay ? recurring("dateLocked") : undefined}
          error={checked && missing.date ? e("dateRequired") : undefined}
          required
        >
          <Input
            type="date"
            value={draft.date}
            disabled={locked || fixedDay}
            onChange={(event) => change({ date: event.target.value })}
          />
        </Field>
        <Field
          label={e("time")}
          error={checked && missing.time ? e("timeRequired") : undefined}
          required
        >
          <Input
            type="time"
            value={draft.time}
            disabled={locked}
            onChange={(event) => change({ time: event.target.value })}
          />
        </Field>
      </Card>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]">
        <Card as="section" aria-labelledby="round-stops" className="flex min-w-0 flex-col gap-3">
          <h3 id="round-stops" ref={listRef} tabIndex={-1} className="text-h4">
            {e("stops")}
          </h3>
          {count === 0 ? (
            <p className={checked ? "text-sm font-medium text-danger" : "text-sm text-muted"}>
              {checked ? e("stopsRequired") : e("empty")}
            </p>
          ) : (
            <>
              <Button
                variant="secondary"
                className="self-start"
                disabled={locked}
                onClick={() => {
                  setStops(suggestOrder(draft.stops));
                  setLive(e("suggested"));
                }}
              >
                {e("suggest")}
              </Button>
              <p className="text-sm text-muted">{e("suggestHint")}</p>
              <ol ref={listBody} className="flex flex-col divide-y divide-line">
                {draft.stops.map((stop, index) => (
                  <li
                    key={stopKey(stop)}
                    aria-invalid={refusal?.stop === index || undefined}
                    className={`flex flex-wrap items-center justify-between gap-2 py-2 ${refusal?.stop === index ? "border-s-4 border-s-danger ps-2" : ""}`}
                  >
                    <div className="flex min-w-0 flex-col text-sm">
                      <span>
                        {e.rich(stop.contact ? "rowContact" : "row", {
                          n: () => <Ltr>{index + 1}</Ltr>,
                          zone: () => <bdi>{stop.zone}</bdi>,
                          contact: () => <bdi>{stop.contact}</bdi>,
                        })}
                      </span>
                      <span className="text-muted">
                        {e.rich(stop.leg === "pickup" ? "legPickup" : "legDelivery", {
                          code: () => <Ltr mono>{stop.tracking_number}</Ltr>,
                        })}
                      </span>
                    </div>
                    <div className="flex gap-1">
                      {([-1, 1] as const).map((by) => {
                        const dir = by < 0 ? "up" : "down";
                        const edge = by < 0 ? index === 0 : index === count - 1;
                        return (
                          <Button
                            key={dir}
                            data-move={`${dir}:${stopKey(stop)}`}
                            variant="ghost"
                            className="min-w-11"
                            // Not `disabled`: at an end of the list the button keeps the focus.
                            aria-disabled={edge || locked}
                            aria-label={e(`${dir}Aria`, { code: stop.tracking_number })}
                            onClick={() => {
                              if (!edge && !locked) moveStop(index, by);
                            }}
                          >
                            <Icon name="cd" className={by < 0 ? "rotate-180" : ""} />
                          </Button>
                        );
                      })}
                      {!isStarted(stop.state) ? (
                        <Button
                          variant="ghost"
                          disabled={locked}
                          aria-label={e("takeAria", { code: stop.tracking_number })}
                          onClick={() => take(index)}
                        >
                          {e("take")}
                        </Button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ol>
            </>
          )}
        </Card>
        {locked ? null : (
          <AddStops round={round} listed={new Set(draft.stops.map(stopKey))} onAdd={add} />
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button disabled={sending} onClick={() => void send()}>
          {sending ? e("saving") : attempt ? e("resend") : round ? e("save") : e("create")}
        </Button>
        <Button
          variant="ghost"
          disabled={sending}
          onClick={() => (dirty ? setLeaving(() => onClose) : onClose())}
        >
          {e("cancel")}
        </Button>
      </div>
      <ConfirmDialog
        open={leaving !== null}
        title={t("leave.title")}
        confirm={t("leave.confirm")}
        cancel={t("leave.keep")}
        sending={t("leave.confirm")}
        busy={false}
        error={null}
        onConfirm={() => {
          const go = leaving;
          setLeaving(null);
          onClose();
          go?.();
        }}
        onClose={() => setLeaving(null)}
      >
        <p>{t("leave.text")}</p>
      </ConfirmDialog>
    </>
  );
}
