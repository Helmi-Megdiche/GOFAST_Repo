"use client";

import { useTranslations } from "next-intl";
import { Badge, type BadgeTone } from "@fastgo/ui";
import type { ApplicationStatus } from "@/lib/driver-applications";

const TONES: Record<ApplicationStatus, BadgeTone> = {
  received: "warning",
  accepted: "success",
  refused: "neutral",
};

export function StatusBadge({ status }: { status: ApplicationStatus }) {
  const t = useTranslations("backoffice.drivers.applications.status");
  return <Badge tone={TONES[status]}>{t(status)}</Badge>;
}
