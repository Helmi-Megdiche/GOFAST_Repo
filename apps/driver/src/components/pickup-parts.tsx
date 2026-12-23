import { useEffect, useRef, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert } from "@fastgo/ui";
import { useMissions } from "@/components/missions-provider";
import type { Mission, MissionRefusal } from "@/lib/data";

/** The mission of the route (`missions/:id`) among the driver's live missions. `undefined` while the first read is not done. */
export function useRouteMission(): { id: string; mission: Mission | null | undefined } {
  const { id = "" } = useParams();
  const { duty, missions, failed } = useMissions();
  if (duty === null) return { id, mission: failed ? null : undefined };
  return { id, mission: missions.find((m) => m.id === id) ?? null };
}

/** The step heading. Focus moves to it on every screen and on `focusKey` changes (after a submit or a step), so a screen reader starts there. */
export function StepHeading({ children, focusKey }: { children: ReactNode; focusKey?: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [focusKey]);
  return (
    <h1
      ref={ref}
      tabIndex={-1}
      className="font-display text-xl font-semibold outline-none focus-visible:underline"
    >
      {children}
    </h1>
  );
}

/** The refusals the pickup screens explain; the others (a lost answer, a storage problem) are the generic error: send again. */
const EXPLAINED = [
  "notFound",
  "illegalMove",
  "invalidTime",
  "eventReused",
  "unknownBarcode",
  "reasonNoteRequired",
  "photoUsed",
  "invalidRequest",
  "unknownParcel",
  "parcelState",
  "offline",
] as const;
type Explained = (typeof EXPLAINED)[number];
const isExplained = (reason: MissionRefusal): reason is Explained =>
  (EXPLAINED as readonly string[]).includes(reason);

/** An error line for a refused answer (role="alert"). */
export function RefusalAlert({ reason }: { reason: MissionRefusal }) {
  const t = useTranslations("driverApp");
  return (
    <Alert tone="error" className="text-start">
      {isExplained(reason) ? t(`pickup.refusal.${reason}`) : t("genericError")}
    </Alert>
  );
}

/** LIV-10: the action did not go out, a waiting proof has to be sent first; the next press tries again. */
export function ProofFirstAlert() {
  const t = useTranslations("driverApp.offline");
  return (
    <Alert tone="warning" className="text-start">
      {t("proofFirst")}
    </Alert>
  );
}

/** A screen of the pickup: the step line, the heading, and a way back. */
export function BackLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link
      to={to}
      className="inline-flex min-h-11 items-center text-sm font-semibold text-ink underline"
    >
      {children}
    </Link>
  );
}

export function useBase(): string {
  return `/${useLocale()}/missions`;
}

/** The loading and not-found states every pickup screen shares. */
export function MissionGate({
  mission,
  children,
}: {
  mission: Mission | null | undefined;
  children: (mission: Mission) => ReactNode;
}) {
  const t = useTranslations("driverApp");
  const base = useBase();
  if (mission === undefined)
    return (
      <p role="status" className="px-4 py-8 text-center text-muted">
        {t("pickup.loading")}
      </p>
    );
  if (mission === null)
    return (
      <div className="flex flex-col gap-4 px-4 py-6">
        <StepHeading>{t("pickup.title")}</StepHeading>
        <Alert tone="error" className="text-start">
          {t("pickup.notFound")}
        </Alert>
        <BackLink to={base}>{t("pickup.back")}</BackLink>
      </div>
    );
  return children(mission);
}
