"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog, Ltr } from "@fastgo/ui";
import { DateOnly, Money, Name } from "@/components/format";
import {
  createPayout,
  fetchCompaniesToPay,
  preparePayouts,
  type CodBalanceItem,
  type PrepareResult,
} from "@/lib/cod";
import { useSession } from "../session";

type State =
  | { phase: "closed" | "loading" | "loadError" }
  | { phase: "confirm"; items: CodBalanceItem[] }
  | { phase: "running"; done: number; total: number }
  | { phase: "done"; result: PrepareResult };

/**
 * A23 "Préparer les virements" (DR30, the accountant): every company of the Tuesday is listed, then one payout is prepared per company. The
 * keys live as long as the screen, so a cut call is retried with its own key. Leaving in the middle loses nothing: the next read says what is left.
 */
export function PrepareTransfers({
  payoutOn,
  count,
  onDone,
}: {
  payoutOn: string;
  /** Companies to prepare, `null` while the balance is not read. */
  count: number | null;
  onDone: () => void;
}) {
  const t = useTranslations("backoffice.payouts.prepare");
  const errors = useTranslations("backoffice.merchantErrors");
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

  async function open() {
    setState({ phase: "loading" });
    const items = await fetchCompaniesToPay(client, payoutOn);
    if (items === "unauthorized") return reload();
    // Closed while the list was read: it stays closed.
    setState((now) =>
      now.phase !== "loading"
        ? now
        : items === null
          ? { phase: "loadError" }
          : { phase: "confirm", items },
    );
  }

  async function run(items: CodBalanceItem[], before?: PrepareResult) {
    setState({ phase: "running", done: 0, total: items.length });
    const result = await preparePayouts({
      items,
      payoutOn,
      keys: keys.current,
      send: (item, key) =>
        createPayout(client, { company_id: item.company_id, payout_on: payoutOn }, key),
      onProgress: (done) => setState({ phase: "running", done, total: items.length }),
      stopped: () => gone.current,
    });
    if (gone.current) return;
    if (result.unauthorized) return reload();
    setState({
      phase: "done",
      result: {
        ...result,
        prepared: [...(before?.prepared ?? []), ...result.prepared],
        skipped: [...(before?.skipped ?? []), ...result.skipped],
      },
    });
    onDone();
  }

  const number = (chunks: ReactNode) => <Ltr>{chunks}</Ltr>;
  return (
    <>
      <Button onClick={() => void open()} disabled={running || !count}>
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
            <Button type="submit" variant="ghost" autoFocus disabled={running}>
              {t(state.phase === "done" ? "close" : "cancel")}
            </Button>
            {state.phase === "confirm" && state.items.length > 0 ? (
              <Button onClick={() => void run(state.items)}>{t("confirm")}</Button>
            ) : null}
            {state.phase === "done" && state.result.failed.length > 0 ? (
              <Button
                onClick={() =>
                  void run(
                    state.result.failed.map((f) => f.item),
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
          {state.phase === "loading" ? <p role="status">{t("loading")}</p> : null}
          {state.phase === "loadError" ? <Alert tone="error">{t("loadError")}</Alert> : null}
          {state.phase === "confirm" ? (
            state.items.length === 0 ? (
              <p>{t("nothing")}</p>
            ) : (
              <>
                <p>{t.rich("text", { date: () => <DateOnly value={payoutOn} /> })}</p>
                <ul aria-label={t("list")} className="max-h-60 overflow-y-auto text-ink">
                  {state.items.map((item) => (
                    <li
                      key={item.company_id}
                      className="flex justify-between gap-3 border-b border-row-line py-1"
                    >
                      <Name>{item.company_name}</Name>
                      <Money millimes={item.collected_millimes} />
                    </li>
                  ))}
                </ul>
                <p className="flex justify-between gap-3 font-semibold text-ink">
                  <span>{t("total")}</span>
                  <Money millimes={state.items.reduce((sum, i) => sum + i.collected_millimes, 0)} />
                </p>
                <Alert tone="warning">{t("warning")}</Alert>
              </>
            )
          ) : null}
          {state.phase === "running" ? (
            <p role="status">
              {t.rich("progress", { done: state.done, of: state.total, n: number })}
            </p>
          ) : null}
          {state.phase === "done" ? (
            <div role="status" className="flex flex-col gap-2 text-ink">
              <p>{t.rich("prepared", { count: state.result.prepared.length, n: number })}</p>
              <p>{t.rich("skipped", { count: state.result.skipped.length, n: number })}</p>
              {state.result.failed.length > 0 ? (
                <>
                  <p>{t.rich("failed", { count: state.result.failed.length, n: number })}</p>
                  <ul className="flex flex-col gap-1 text-danger">
                    {state.result.failed.map(({ item, refusal }) => (
                      <li key={item.company_id} className="flex flex-col">
                        <span className="font-semibold">
                          <Name>{item.company_name}</Name>
                        </span>
                        <span>{errors(refusal)}</span>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </Dialog>
    </>
  );
}
