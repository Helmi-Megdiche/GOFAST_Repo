"use client";

import type { ReactNode } from "react";
import { Alert, Button } from "@fastgo/ui";
import { landingSlug, pathOf } from "@/lib/nav";
import { isBackofficeRole } from "@fastgo/domain";
import { NoAccess } from "../guard-pages";
import { useSession } from "../session";

/** The 403 of the API on a screen: the same page as a role the matrix does not allow. */
export function ForbiddenPage() {
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  return <NoAccess landing={pathOf(isBackofficeRole(role) ? landingSlug(role) : "")} />;
}

export function Loading({ children }: { children: ReactNode }) {
  return (
    <p role="status" aria-busy="true" className="text-muted">
      {children}
    </p>
  );
}

export function ReadError({
  message,
  retry,
  onRetry,
}: {
  message: string;
  retry: string;
  onRetry: () => void;
}) {
  return (
    <Alert tone="error">
      <span className="flex flex-col items-start gap-2">
        {message}
        <Button size="sm" variant="secondary" onClick={onRetry}>
          {retry}
        </Button>
      </span>
    </Alert>
  );
}
