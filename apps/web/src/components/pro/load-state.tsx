import type { ReactNode } from "react";
import { Alert, Button } from "@fastgo/ui";

/** The busy and error states of a merchant list. */
export function Loading({ children }: { children: ReactNode }) {
  return (
    <p aria-busy="true" className="text-muted">
      {children}
    </p>
  );
}

export function LoadError({
  title,
  retry,
  onRetry,
}: {
  title: string;
  retry: string;
  onRetry: () => void;
}) {
  return (
    <Alert tone="error">
      <span className="flex flex-col items-start gap-2">
        {title}
        <Button size="sm" variant="secondary" onClick={onRetry}>
          {retry}
        </Button>
      </span>
    </Alert>
  );
}
