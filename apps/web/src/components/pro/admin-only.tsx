"use client";

import type { ReactNode } from "react";
import { Alert } from "@fastgo/ui";
import type { Session } from "@/lib/data/session";
import { useSession } from "@/lib/data/use-session";

/**
 * H5: a company's invoices, statements, COD, team and company page are for its admins; a `user` only
 * creates, tracks and cancels orders. For anyone else the children never mount, so nothing is asked for. The API refuses a
 * `user` too (403 ACCESS_DENIED). Goes inside `RequireSession`.
 */
export function AdminOnly({
  message,
  children,
}: {
  message: string;
  children: (session: Session) => ReactNode;
}) {
  const session = useSession();
  if (session?.role !== "admin") return <Alert tone="info">{message}</Alert>;
  return <>{children(session)}</>;
}
