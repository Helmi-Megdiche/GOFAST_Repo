import { useTranslations } from "next-intl";
import { cn, Icon, Ltr } from "@fastgo/ui";
import { splitMinutes } from "@/lib/dashboard";
import { orderSteps, type Step, type StepNote } from "@/lib/order-steps";
import type { OrderDetail } from "@/lib/orders";
import { DateTime } from "../format";

const BAR = {
  done: "bg-selected-edge",
  current: "bg-orange",
  late: "bg-danger",
  failed: "bg-danger",
  todo: "bg-line",
  skipped: "bg-line",
} as const;

const RED = new Set<Step["state"]>(["late", "failed"]);

/** BO10 (A03): where the order stands, as a list: a row on a wide screen, stacked on a narrow one. */
export function OrderStepLine({ order, now }: { order: OrderDetail; now: Date }) {
  const t = useTranslations("backoffice.orders.detail.steps");
  return (
    <ol
      aria-label={t("label")}
      className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 md:flex-row md:gap-2.5"
    >
      {orderSteps(order, now).map((step) => (
        <li
          key={step.key}
          aria-current={step.state === "current" || step.state === "late" ? "step" : undefined}
          className="flex min-w-0 flex-1 gap-3 md:flex-col md:gap-1.5"
        >
          <span
            aria-hidden="true"
            className={cn("w-1 shrink-0 rounded-full md:h-1 md:w-full", BAR[step.state])}
          />
          <div className="flex min-w-0 flex-col">
            <span
              className={cn(
                "flex items-center gap-1 text-xs",
                step.state === "todo" || step.state === "skipped" ? "text-muted" : "font-semibold",
                RED.has(step.state) && "text-danger",
              )}
            >
              {RED.has(step.state) ? <Icon name="warn" size="sm" /> : null}
              {t(step.key)}
              <span className="sr-only">{t(`state.${step.state}`)}</span>
            </span>
            <StepDetail step={step} />
          </div>
        </li>
      ))}
    </ol>
  );
}

function StepDetail({ step }: { step: Step }) {
  return (
    <>
      {step.at ? (
        <span className="text-2xs text-muted">
          <DateTime value={step.at} />
        </span>
      ) : null}
      {step.notes.map((note) => (
        <Note key={note.kind} note={note} />
      ))}
    </>
  );
}

function Note({ note }: { note: StepNote }) {
  const t = useTranslations("backoffice.orders.detail.steps");
  if (note.kind === "promised")
    return (
      <span className="text-2xs text-muted">
        {t.rich("promised", { date: () => <DateTime value={note.at} /> })}
      </span>
    );
  if (note.kind !== "late")
    return <span className="text-2xs font-medium text-danger">{t(note.kind)}</span>;
  const { hours, minutes } = splitMinutes(note.minutes);
  return (
    <span className="text-2xs font-medium text-danger">
      {t.rich("late", {
        hours,
        minutes,
        mm: String(minutes).padStart(2, "0"),
        n: (chunks) => <Ltr>{chunks}</Ltr>,
      })}
    </span>
  );
}
