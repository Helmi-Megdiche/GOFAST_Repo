import type { ReactNode } from "react";
import { cn } from "@fastgo/ui";

export type InstallStep = { title: ReactNode; hint: string };

/**
 * One numbered list of install steps (IP01): a circle per step, navy, and orange for the last one.
 * The circle is decoration: the list already numbers its items for assistive technology.
 */
export function InstallSteps({ steps }: { steps: InstallStep[] }) {
  return (
    <ol className="flex flex-col gap-4">
      {steps.map((step, index) => {
        const last = index === steps.length - 1;
        return (
          <li key={index} className="flex items-start gap-4">
            <span
              aria-hidden="true"
              className={cn(
                "flex size-9 shrink-0 items-center justify-center rounded-full text-sm font-bold",
                last ? "bg-orange text-navy-deep" : "bg-inverse text-on-inverse",
              )}
            >
              {index + 1}
            </span>
            <div className="min-w-0">
              <p className="flex flex-wrap items-center gap-1.5 font-semibold">{step.title}</p>
              <p className="text-sm text-muted">{step.hint}</p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
