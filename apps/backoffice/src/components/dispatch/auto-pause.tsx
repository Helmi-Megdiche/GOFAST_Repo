"use client";

import { useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button } from "@fastgo/ui";
import { todayTunis } from "@/lib/dates";
import {
  autoLine,
  pauseAutoDispatch,
  resumeAutoDispatch,
  type AutoPause,
  type QueueAnswer,
} from "@/lib/dispatch";
import { DateTime, ltrNumber } from "../format";
import { useSession } from "../session";

// BO-15 ZA6: staff pause automatic dispatch at once (one click, undone by one click), and a band on A06 says it is paused.

type Outcome = "paused" | "resumed" | "off" | "gone" | "unavailable" | "forbidden";

/**
 * The pause as the screen knows it, and the two calls. `answer` is the queue read; the last good one is kept, so a read that runs or
 * fails never takes the band away. The answer of a call stands until a queue whose read started after it: `nextOrder` numbers the starts of the
 * reads and the answers of the calls (`started` on the read). `announce` puts a sentence in the notice of
 * the screen; `refresh` reads the queue again.
 */
export function useAutoPause(
  answer: (QueueAnswer & { at: number; started: number }) | null,
  {
    nextOrder,
    announce,
    refresh,
  }: {
    nextOrder: () => number;
    announce: (notice: { tone: "success" | "error"; text: string }) => void;
    refresh: () => void;
  },
) {
  const t = useTranslations("backoffice.dispatch.auto.pause");
  const { client, reload: reloadSession } = useSession();
  const [kept, setKept] = useState(answer);
  if (answer?.status === "ok" && answer !== kept) setKept(answer);
  const latest = answer?.status === "ok" ? answer : kept;
  const queue = latest?.status === "ok" ? latest.queue : null;
  const [acted, setActed] = useState<{ pause: AutoPause | null; order: number } | null>(null);
  const pause =
    acted && (latest === null || latest.started < acted.order)
      ? acted.pause
      : (queue?.auto_dispatch_pause ?? null);
  // The ref stops a second click that comes before the button is drawn disabled.
  const busy = useRef(false);
  const [running, setRunning] = useState(false);

  const run = async (call: () => Promise<{ status: string; pause?: AutoPause }>) => {
    if (busy.current) return;
    busy.current = true;
    setRunning(true);
    const result = await call();
    busy.current = false;
    setRunning(false);
    if (result.status === "unauthorized") {
      reloadSession();
      return;
    }
    const outcome = result.status as Outcome;
    const done = outcome === "paused" || outcome === "resumed";
    if (done) setActed({ pause: result.pause ?? null, order: nextOrder() });
    announce({ tone: done ? "success" : "error", text: t(outcome) });
    refresh();
  };

  return {
    pause,
    running,
    start: () => void run(() => pauseAutoDispatch(client)),
    resume: () => {
      if (pause) void run(() => resumeAutoDispatch(client, pause.id));
    },
  };
}

/** The band of a paused automatic dispatch, for every role of the queue; `onResume` only for the roles that may (DR08). */
export function PauseBand({
  pause,
  running,
  onResume,
  compact,
}: {
  pause: AutoPause;
  running: boolean;
  onResume: (() => void) | null;
  /** The three columns: a few lines, to leave them the height, and an outlined button (the one filled button is the offer). */
  compact?: boolean;
}) {
  const t = useTranslations("backoffice.dispatch.auto.pause");
  const title = useId();
  const day = (value: string) => todayTunis(new Date(value));
  const values = {
    // the day too when the pause is not of today
    time: () => (
      <DateTime
        value={pause.paused_at}
        style={day(pause.paused_at) === todayTunis() ? "time" : "dateTime"}
      />
    ),
    name: () => <bdi>{pause.paused_by_name}</bdi>,
  };
  return (
    <section aria-labelledby={title}>
      <Alert tone="warning">
        <div
          className={
            compact
              ? "flex flex-wrap items-center gap-x-4 gap-y-1"
              : "flex flex-col items-start gap-2"
          }
        >
          <h2 id={title} className={compact ? "text-sm font-semibold" : "text-h4"}>
            {t("title")}
          </h2>
          <p className="font-medium">
            {t.rich(pause.paused_by_name ? "sinceBy" : "since", values)}
          </p>
          <p>{t("effect")}</p>
          {onResume ? (
            <Button
              size={compact ? "sm" : "md"}
              variant={compact ? "secondary" : "primary"}
              disabled={running}
              onClick={onResume}
            >
              {t("resume")}
            </Button>
          ) : null}
        </div>
      </Alert>
    </section>
  );
}

/** Whether the server makes the first offers, and from when; `onPause` (DR08) stops it while the setting is on. */
export function AutoDispatchLine({
  minutes,
  running,
  onPause,
  short,
}: {
  minutes: number | null | undefined;
  running: boolean;
  onPause: (() => void) | null;
  /** The head of the three columns says it in fewer words. */
  short?: boolean;
}) {
  const t = useTranslations("backoffice.dispatch.auto");
  const line = autoLine(minutes);
  const key = short ? (`short.${line.key}` as const) : line.key;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <p className="text-sm text-muted">
        {line.key === "before"
          ? t.rich(short ? "short.before" : "before", { n: ltrNumber, minutes: line.minutes })
          : t(key)}
      </p>
      {onPause && line.key !== "off" ? (
        <Button size="sm" variant="secondary" disabled={running} onClick={onPause}>
          {t("pause.button")}
        </Button>
      ) : null}
    </div>
  );
}
