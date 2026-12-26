import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button } from "@fastgo/ui";
import { useMissions } from "@/components/missions-provider";
import { useLeft } from "@/components/use-left";
import type { Mission, MissionRefusal } from "@/lib/data";
import type { StoredProblem } from "@/lib/offline-queue";
import { serverClock } from "@/lib/server-clock";

/** The mission of the route (`missions/:id`) among the driver's live missions. `undefined` while the first read is not done. */
export function useRouteMission(): { id: string; mission: Mission | null | undefined } {
  const { id = "" } = useParams();
  const { duty, missions, failed } = useMissions();
  if (duty === null) return { id, mission: failed === null ? undefined : null };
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

/**
 * LIV-10: "Je suis arrivé". Kept on the phone at the press; the button waits for the outcome. Without an answer the mission shows as
 * arrived and the arrival is sent later.
 */
export function useArrive(mission: Mission) {
  const { delivery } = useMissions();
  const left = useLeft();
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<MissionRefusal | null>(null);
  /** Another tab holds the arrival and this one does not show it (its storage cannot be written). */
  const [elsewhere, setElsewhere] = useState(false);
  async function arrive() {
    setBusy(true);
    setRefusal(null);
    setElsewhere(false);
    const signal = left();
    const out = await delivery.submit(
      {
        kind: "arrival",
        missionId: mission.id,
        trackingCode: mission.trackingCode,
        event: { eventId: crypto.randomUUID(), occurredAt: serverClock.press() },
      },
      { left: signal },
    );
    if (signal.aborted) return;
    setBusy(false);
    // An arrival has no photo and no code: a refusal is one of the mission's.
    if (out.kind === "refused") setRefusal(out.reason as MissionRefusal);
    setElsewhere(out.kind === "waiting");
  }
  const kept =
    (elsewhere && mission.status === "accepted") ||
    delivery.items.some((i) => i.kind === "arrival" && i.missionId === mission.id);
  return { busy, refusal, kept, arrive: () => void arrive() };
}

/** LIV-10: what waits to be sent for the mission, and the button that sends it again. */
export function MissionWaiting({ title, children }: { title?: string; children: ReactNode }) {
  const t = useTranslations("driverApp.delivery");
  const { delivery } = useMissions();
  return (
    <Alert tone="warning" className="text-start">
      {title === undefined ? null : <p className="font-semibold">{title}</p>}
      {children}
      <Button
        size="md"
        variant="secondary"
        className="mt-2"
        disabled={delivery.sending}
        onClick={() => void delivery.retry()}
      >
        {delivery.sending ? t("pendingSending") : t("pendingRetry")}
      </Button>
    </Alert>
  );
}

/** The reasons whose pickup sentence also fits an action that was sent later. */
const FITS_LATER = ["notFound", "illegalMove", "invalidTime", "unknownBarcode"] as const;
const fitsLater = (reason: string): reason is (typeof FITS_LATER)[number] =>
  (FITS_LATER as readonly string[]).includes(reason);

/** LIV-10: why an arrival, a pickup or a failed pickup kept on the phone did not go through, or what to read about it (R304). */
export function MoveProblem({ entry }: { entry: StoredProblem }) {
  const t = useTranslations("driverApp");
  const { action, problem } = entry;
  if (problem.kind === "notice") return <p>{t("pickup.keepNotice")}</p>;
  if (problem.kind === "photo")
    return (
      <p>
        {t(`offline.actionProblem.${problem.reason === "lost" ? "photoLost" : "photoRefused"}`)}
      </p>
    );
  return (
    <>
      <p>
        {t(
          `offline.actionProblem.${action === "arrival" || action === "pickup" ? action : "pickupFailure"}`,
        )}
      </p>
      {fitsLater(problem.reason) ? <p>{t(`pickup.refusal.${problem.reason}`)}</p> : null}
    </>
  );
}

/** AL06, AL09: the problems about the mission itself (its arrival, its pickup), not about a parcel. */
export function MoveProblems({ missionId }: { missionId: string }) {
  const { delivery } = useMissions();
  return delivery.problems
    .filter((p) => p.missionId === missionId && p.parcelId.startsWith("#"))
    .map((entry) => (
      <Alert
        key={entry.parcelId}
        tone={entry.problem.kind === "notice" ? "warning" : "error"}
        className="text-start"
      >
        <MoveProblem entry={entry} />
      </Alert>
    ));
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
