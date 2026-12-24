"use client";

import { useTranslations } from "next-intl";
import { Badge, type BadgeTone } from "@fastgo/ui";
import type { StaffFileAccount, StaffLeaveStatus } from "@/lib/staff";

/** The role of an account: a back-office role, or "Livreur". */
export function useAccountRole() {
  const roles = useTranslations("backoffice.roles");
  const others = useTranslations("backoffice.audit.roles");
  return (role: StaffFileAccount["role"]) => (role === "driver" ? others(role) : roles(role));
}

const LEAVE_TONE: Record<StaffLeaveStatus, BadgeTone> = {
  requested: "warning",
  approved: "success",
  refused: "danger",
  canceled: "neutral",
};

export function LeaveBadge({ status }: { status: StaffLeaveStatus }) {
  const t = useTranslations("backoffice.hr.leaves.states");
  return <Badge tone={LEAVE_TONE[status]}>{t(status)}</Badge>;
}
