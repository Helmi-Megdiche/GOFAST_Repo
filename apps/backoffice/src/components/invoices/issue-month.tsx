"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog } from "@fastgo/ui";
import { Money, Month, Name, ltrNumber } from "@/components/format";
import { todayTunis } from "@/lib/dates";
import {
  fetchOpenDrafts,
  isMonthOver,
  issueDrafts,
  issueSeenDraft,
  type InvoiceDraft,
  type IssueResult,
} from "@/lib/invoice-drafts";
import { useSession } from "../session";
import { useRead } from "../orders/use-read";
import { MissingAmounts } from "./missing-amounts";

type State =
  | { phase: "closed" | "loading" | "loadError" }
  | { phase: "confirm"; items: InvoiceDraft[] }
  | { phase: "running"; done: number; total: number }
  | { phase: "done"; result: IssueResult };

const over = (drafts: InvoiceDraft[]) => {
  const today = todayTunis();
  return drafts.filter((d) => isMonthOver(d.period, today));
};

/**
 * A19 "Émettre les factures mensuelles" (FIN-02, DR25, the accountant): every draft whose month is over is listed, then issued one by one.
 * The keys live as long as the screen, so a cut call is retried with its own key. Leaving in the middle loses nothing: the next read says
 * what is left.
 */
export function IssueMonth({ onDone }: { onDone: () => void }) {
  const t = useTranslations("backoffice.invoices.drafts");
  const { client, reload } = useSession();
  const [state, setState] = useState<State>({ phase: "closed" });
  const keys = useRef(new Map<string, string>());
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  const running = state.phase === "running";
  // A draft that changed is not retried from here: the list, read again when the dialog opens, shows its new amount first.
  const retryable =
    state.phase === "done" ? state.result.failed.filter((f) => f.refusal !== "changed") : [];
  const counted = useRead(async (api) => {
    const drafts = await fetchOpenDrafts(api);
    if (drafts === "unauthorized") return { status: "unauthorized" as const };
    return drafts === null
      ? { status: "unavailable" as const }
      : { status: "ok" as const, count: over(drafts).length };
  }, "invoice-drafts-count");
  // `null`: still reading (nothing to click yet). A failed read keeps the button: the dialog says what is wrong.
  const answer = counted.answer;
  const count = answer?.status === "ok" ? answer.count : null;

  async function open() {
    setState({ phase: "loading" });
    const drafts = await fetchOpenDrafts(client);
    if (drafts === "unauthorized") return reload();
    // Closed while the list was read: it stays closed.
    setState((now) =>
      now.phase !== "loading"
        ? now
        : drafts === null
          ? { phase: "loadError" }
          : { phase: "confirm", items: over(drafts) },
    );
  }

  async function run(drafts: InvoiceDraft[], before?: IssueResult) {
    setState({ phase: "running", done: 0, total: drafts.length });
    const result = await issueDrafts({
      drafts,
      keys: keys.current,
      send: (draft, key) => issueSeenDraft(client, draft, key),
      onProgress: (done) => setState({ phase: "running", done, total: drafts.length }),
      stopped: () => gone.current,
    });
    if (gone.current) return;
    if (result.unauthorized) return reload();
    setState({
      phase: "done",
      result: {
        ...result,
        issued: [...(before?.issued ?? []), ...result.issued],
        skipped: [...(before?.skipped ?? []), ...result.skipped],
        // The changed ones were not retried: they stay in the report.
        failed: [
          ...(before?.failed.filter((f) => f.refusal === "changed") ?? []),
          ...result.failed,
        ],
      },
    });
    counted.reload();
    onDone();
  }

  return (
    <>
      <Button onClick={() => void open()} disabled={running || answer === null || count === 0}>
        {count === null ? t("action") : t("actionCount", { count: String(count) })}
      </Button>
      <Dialog
        open={state.phase !== "closed"}
        onClose={() => {
          if (!running) setState({ phase: "closed" });
        }}
        locked={running}
        title={t("title")}
        actions={
          <>
            <Button
              // A new button when the run ends, so it takes the focus the disabled one lost.
              key={state.phase === "done" ? "close" : "cancel"}
              type="submit"
              variant="ghost"
              autoFocus
              disabled={running}
            >
              {t(state.phase === "done" ? "close" : "cancel")}
            </Button>
            {state.phase === "confirm" && state.items.length > 0 ? (
              <Button onClick={() => void run(state.items)}>{t("confirm")}</Button>
            ) : null}
            {state.phase === "done" && retryable.length > 0 ? (
              <Button
                onClick={() =>
                  void run(
                    retryable.map((f) => f.draft),
                    state.result,
                  )
                }
              >
                {t("retry")}
              </Button>
            ) : null}
          </>
        }
      >
        <div className="flex flex-col gap-3 text-start">
          {state.phase === "loading" ? <p role="status">{t("listLoading")}</p> : null}
          {state.phase === "loadError" ? <Alert tone="error">{t("listError")}</Alert> : null}
          {state.phase === "confirm" ? (
            state.items.length === 0 ? (
              <p>{t("nothing")}</p>
            ) : (
              <>
                <ul aria-label={t("list")} className="max-h-60 overflow-y-auto text-ink">
                  {state.items.map((draft) => (
                    <li
                      key={draft.id}
                      className="flex justify-between gap-3 border-b border-row-line py-1"
                    >
                      <span className="flex min-w-0 flex-col">
                        <Name>{draft.company_name}</Name>
                        <span className="text-muted">
                          <Month value={draft.period} />
                        </span>
                      </span>
                      <Money millimes={draft.total_millimes} />
                    </li>
                  ))}
                </ul>
                <p className="flex justify-between gap-3 font-semibold text-ink">
                  <span>{t("total")}</span>
                  <Money millimes={state.items.reduce((sum, d) => sum + d.total_millimes, 0)} />
                </p>
                <Alert tone="warning">
                  <p>{t("warning")}</p>
                  <MissingAmounts drafts={state.items} />
                </Alert>
              </>
            )
          ) : null}
          {state.phase === "running" ? (
            <p role="status">
              {t.rich("progress", { done: state.done, of: state.total, n: ltrNumber })}
            </p>
          ) : null}
          {state.phase === "done" ? <Outcome result={state.result} /> : null}
        </div>
      </Dialog>
    </>
  );
}

function Outcome({ result }: { result: IssueResult }) {
  const t = useTranslations("backoffice.invoices.drafts");
  return (
    <div role="status" className="flex flex-col gap-2 text-ink">
      <p>{t.rich("issued", { count: result.issued.length, n: ltrNumber })}</p>
      <p>{t.rich("skipped", { count: result.skipped.length, n: ltrNumber })}</p>
      {result.failed.length > 0 ? (
        <>
          <p>{t.rich("failed", { count: result.failed.length, n: ltrNumber })}</p>
          <ul className="flex flex-col gap-1 text-danger">
            {result.failed.map(({ draft, refusal }) => (
              <li key={draft.id} className="flex flex-col">
                <span className="font-semibold">
                  <Name>{draft.company_name}</Name>
                </span>
                <span>
                  <Month value={draft.period} />
                </span>
                <span>{t(`errors.${refusal}`)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
