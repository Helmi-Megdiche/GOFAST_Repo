import type { ReactNode } from "react";
import { cn } from "../lib/cn";

export type StepState = "done" | "current" | "todo";

export type Step = { label: ReactNode; state: StepState };

const BARS: Record<StepState, string> = {
  done: "bg-ink",
  current: "origin-left animate-fill bg-orange rtl:origin-right",
  todo: "bg-line",
};
const LABELS: Record<StepState, string> = {
  done: "text-ink",
  current: "font-semibold text-ink",
  todo: "text-muted",
};

/** The steps in a row. On a phone five names do not fit: bars alone, and the current step in words under them. */
export function Stepper({
  steps,
  label,
  stateLabels,
  className,
}: {
  steps: Step[];
  /** Accessible name of the list, e.g. "Order progress". */
  label: string;
  /** Visually hidden text read before each step so the state is not conveyed by color alone. */
  stateLabels: Record<StepState, string>;
  className?: string;
}) {
  const current = steps.findIndex((step) => step.state === "current");
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <ol aria-label={label} className="flex gap-1 text-xs">
        {steps.map((step, index) => (
          <li
            key={index}
            aria-current={step.state === "current" ? "step" : undefined}
            className={cn("min-w-0 flex-1", LABELS[step.state])}
          >
            <span className={cn("block h-1 rounded-full", BARS[step.state])} />
            <span className="block pt-2 max-sm:sr-only">
              <span className="sr-only">{stateLabels[step.state]}: </span>
              {step.label}
            </span>
          </li>
        ))}
      </ol>
      {current < 0 ? null : (
        <p aria-hidden="true" className="text-sm font-semibold sm:hidden">
          {steps[current]?.label}
        </p>
      )}
    </div>
  );
}
