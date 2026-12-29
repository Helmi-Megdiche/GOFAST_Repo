"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Icon } from "@fastgo/ui";
import { handledCount, sendEach, type FocusStop } from "@/lib/alert-groups";
import { updateAlert, type AlertStep, type StaffAlert } from "@/lib/alerts";
import { ConfirmDialog } from "../confirm-dialog";
import { useSession } from "../session";

/** What the person confirms: the open alerts of one group as they were then. Those that arrive later are not in it. */
export type MarkAllTarget = {
  key: string;
  name: string;
  ids: string[];
  partial: boolean;
  /** Where the focus can go afterwards, as the page was then: a live read may remove the group meanwhile. */
  after: FocusStop[];
};

export type MarkAllResult = {
  target: MarkAllTarget;
  /** The alerts marked, as the server gave them back; null for one that no longer exists. */
  changed: Record<string, StaffAlert | null>;
  done: string[];
  failure: Exclude<AlertStep, { status: "ok" }> | null;
};

/**
 * The confirm and the run of "mark all as handled": one PATCH for each alert, a few at a time, with the number done shown. It stops at
 * the first refusal or cut, or when the list is left.
 */
export function MarkAllDialog({
  target,
  onClose,
  onDone,
}: {
  target: MarkAllTarget | null;
  onClose: () => void;
  onDone: (result: MarkAllResult) => void;
}) {
  const t = useTranslations("backoffice.alerts.group.confirm");
  const { client } = useSession();
  const [done, setDone] = useState<number | null>(null);
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);
  const total = target?.ids.length ?? 0;
  const run = async () => {
    if (!target) return;
    setDone(0);
    const changed: MarkAllResult["changed"] = {};
    const sent = await sendEach(
      target.ids,
      async (id): Promise<AlertStep> => {
        if (left.current) return { status: "unavailable" };
        const step = await updateAlert(client, id, true);
        if (step.status === "ok") changed[id] = step.item;
        else if (step.status === "refused" && step.refusal === "gone") changed[id] = null;
        return step;
      },
      setDone,
    );
    setDone(null);
    onDone({ target, changed, ...sent });
  };
  const busy = done !== null;
  return (
    <ConfirmDialog
      open={target !== null}
      title={t("title", { count: total })}
      confirm={t("action", { count: total })}
      cancel={t("cancel")}
      sending={t("sending")}
      busy={busy}
      error={null}
      onConfirm={() => void run()}
      onClose={onClose}
    >
      <p className="font-semibold text-ink">{target?.name}</p>
      <p>{t("note")}</p>
      {target?.partial ? <p>{t("partial")}</p> : null}
      {busy ? (
        <div className="flex flex-col gap-1">
          <progress
            className="h-2 w-full accent-orange"
            max={total}
            value={done}
            aria-label={t("progress", { done, total })}
          />
          <p>{t("progress", { done, total })}</p>
        </div>
      ) : null}
    </ConfirmDialog>
  );
}

/**
 * What to say after a run that stopped: the number marked as a fresh read shows it, or that some may have been when it cannot be
 * told (an answer lost on the way may still have been saved). `stopped` is false when all of them turn out to be marked.
 */
export function useStoppedSentence() {
  const t = useTranslations("backoffice.alerts.group");
  return (
    { target, done, failure }: Pick<MarkAllResult, "target" | "done" | "failure">,
    fresh: Parameters<typeof handledCount>[2],
    openOnly: boolean,
  ): { stopped: boolean; text: string } => {
    const total = target.ids.length;
    const marked = handledCount(target.ids, done, fresh, openOnly);
    if (marked === total) return { stopped: false, text: t("done", { count: total }) };
    const problem =
      failure?.status === "refused" && failure.refusal !== "settled"
        ? failure.refusal
        : "unavailable";
    return {
      stopped: true,
      text:
        marked === null
          ? t(`unsure.${problem}`, { total })
          : t(`stopped.${problem}`, { done: marked, total }),
    };
  };
}

export function StoppedNotice({ text }: { text: string }) {
  return (
    // No role: the status line already says it once.
    <p className="flex items-start gap-2.5 rounded-lg bg-warning-light px-3.5 py-3 text-sm text-alert-warning">
      <Icon name="warn" className="mt-px" />
      <span className="min-w-0 flex-1">{text}</span>
    </p>
  );
}
