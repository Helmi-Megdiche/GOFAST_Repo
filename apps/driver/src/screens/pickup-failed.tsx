import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { FAILURE_REASONS, type FailureReason } from "@fastgo/domain";
import { Alert, Button, Field, Icon, RadioCard, Textarea } from "@fastgo/ui";
import { useMissions } from "@/components/missions-provider";
import {
  BackLink,
  MissionGate,
  RefusalAlert,
  StepHeading,
  useRouteMission,
  ProofFirstAlert,
} from "@/components/pickup-parts";
import { missionPort, type Mission, type MissionRefusal } from "@/lib/data";
import { PHOTO_ACCEPT, preparePhoto } from "@/lib/photo";

type Pending = {
  eventId: string;
  occurredAt: string;
  reasonCode: FailureReason;
  reasonNote?: string;
  photoId: string;
};
type Problem =
  | { kind: "refusal"; reason: MissionRefusal }
  | { kind: "photo"; key: "photoInvalid" | "photoRefused" | "photoMissionEnded" }
  | { kind: "reason" | "note" | "photoMissing" }
  | null;

/** AL08 (R502, LIV-05): the pickup cannot be done. A reason of the contract, a comment for `other`, and a photo, then `pickupFailed`. */
export function FailForm({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.pickupFail");
  const tp = useTranslations("driverApp.pickup");
  const locale = useLocale();
  const navigate = useNavigate();
  const { refresh, noteServerTime, delivery } = useMissions();
  const [reason, setReason] = useState<FailureReason | null>(null);
  const [text, setText] = useState("");
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>(null);
  const [held, setHeld] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preparing, setPreparing] = useState(false);
  // One key per chosen photo; the photo id is kept once stored, so a retry of the event does not upload again.
  const photoKey = useRef<string>("");
  const photoId = useRef<string | null>(null);
  // Set at the first send: the reason, the note and the photo are part of the event, so a retry sends exactly these and the inputs are locked.
  const pending = useRef<Pending | null>(null);
  const [locked, setLocked] = useState(false);
  const problemRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (photo === null) return;
    const url = URL.createObjectURL(photo);
    // A microtask: no state is set in the effect body itself.
    queueMicrotask(() => setPreview(url));
    return () => URL.revokeObjectURL(url);
  }, [photo]);

  useEffect(() => {
    if (problem !== null) problemRef.current?.focus();
  }, [problem]);

  async function choosePhoto(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    // The input stays enabled while a photo is prepared, so focus is not lost; a second choice then is ignored.
    if (file === undefined || preparing) return;
    setPreparing(true);
    let ready: Blob | null;
    try {
      ready = await preparePhoto(file);
    } finally {
      setPreparing(false);
    }
    if (ready === null) {
      setProblem({ kind: "photo", key: "photoInvalid" });
      return;
    }
    photoKey.current = crypto.randomUUID();
    photoId.current = null;
    setProblem(null);
    setPhoto(ready);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (preparing) return;
    if (pending.current !== null) return void sendEvent(pending.current);
    if (reason === null) return setProblem({ kind: "reason" });
    if (reason === "other" && text.trim() === "") return setProblem({ kind: "note" });
    if (photo === null) return setProblem({ kind: "photoMissing" });
    // The time of the press, before anything is awaited.
    const tappedAt = new Date().toISOString();
    setBusy(true);
    setProblem(null);
    try {
      if (photoId.current === null) {
        const up = await missionPort().uploadPhoto(mission.id, photo, photoKey.current);
        if (!up.ok) {
          setProblem(
            up.reason === "invalidPhoto"
              ? { kind: "photo", key: "photoInvalid" }
              : up.reason === "photoRefused"
                ? { kind: "photo", key: "photoRefused" }
                : up.reason === "missionEnded"
                  ? { kind: "photo", key: "photoMissionEnded" }
                  : {
                      kind: "refusal",
                      reason:
                        up.reason === "illegalMove"
                          ? "illegalMove"
                          : up.reason === "notFound"
                            ? "notFound"
                            : "unavailable",
                    },
          );
          setBusy(false);
          return;
        }
        photoId.current = up.photoId;
      }
      pending.current = {
        eventId: crypto.randomUUID(),
        occurredAt: tappedAt,
        reasonCode: reason,
        ...(reason === "other" ? { reasonNote: text.trim() } : {}),
        photoId: photoId.current,
      };
    } catch {
      setProblem({ kind: "refusal", reason: "unavailable" });
      setBusy(false);
      return;
    }
    await sendEvent(pending.current);
  }

  async function sendEvent(event: Pending) {
    setLocked(true);
    setBusy(true);
    setProblem(null);
    setHeld(false);
    try {
      // LIV-10: nothing live overtakes a waiting proof. The event is kept for the next press.
      if (!(await delivery.mayAct())) return setHeld(true);
      const result = await missionPort().pickupFailed(mission.id, event);
      noteServerTime(result.serverNow);
      if (result.ok) {
        void navigate(`/${locale}/missions`, { state: { notice: "pickupFailed" } });
        void refresh();
        return;
      }
      if (result.reason !== "unavailable") {
        pending.current = null;
        setLocked(false);
      }
      // The photo is single use: after a refusal about it, a new upload (new key) is needed.
      if (result.reason === "photoUsed") {
        photoId.current = null;
        photoKey.current = crypto.randomUUID();
      }
      setProblem({ kind: "refusal", reason: result.reason });
    } catch {
      setProblem({ kind: "refusal", reason: "unavailable" });
    } finally {
      setBusy(false);
    }
  }

  const noteError = problem?.kind === "note";
  return (
    <form
      onSubmit={(event) => void submit(event)}
      noValidate
      className="flex flex-col gap-5 px-4 py-4"
    >
      <BackLink to={`/${locale}/missions/${mission.id}`}>{tp("title")}</BackLink>
      <StepHeading>{t("title")}</StepHeading>

      <fieldset className="flex flex-col gap-2">
        <legend className="pb-2 font-semibold">{t("why")}</legend>
        {FAILURE_REASONS.map((code) => (
          <RadioCard
            key={code}
            name="reason"
            value={code}
            checked={reason === code}
            onChange={() => {
              setReason(code);
              setProblem(null);
            }}
            disabled={locked || busy}
            title={t(`reason.${code}`)}
          />
        ))}
      </fieldset>

      {reason === "other" ? (
        <Field
          label={t("note")}
          required
          error={noteError ? tp("refusal.reasonNoteRequired") : undefined}
        >
          <Textarea
            disabled={locked || busy}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </Field>
      ) : null}

      <div className="flex flex-col gap-2">
        <input
          id="pickup-photo"
          type="file"
          accept={PHOTO_ACCEPT}
          capture="environment"
          disabled={locked || busy}
          aria-required
          onChange={(event) => void choosePhoto(event)}
          className="peer sr-only"
        />
        <label
          htmlFor="pickup-photo"
          className="inline-flex h-[54px] cursor-pointer items-center justify-center gap-2 rounded-lg border-[1.5px] border-ink bg-surface px-4 font-semibold peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-orange-dark"
        >
          <Icon name="scan" />
          {photo === null ? t("photo") : t("photoChange")}
        </label>
        {preparing ? (
          <p role="status" className="text-sm text-muted">
            {tp("photoPreparing")}
          </p>
        ) : null}
        {preview === null || photo === null ? null : (
          <img
            src={preview}
            alt={t("photoPreview")}
            className="max-h-60 w-full rounded-lg object-contain"
          />
        )}
      </div>

      {locked ? (
        <Alert tone="warning" className="text-start">
          {tp("pendingLocked")}
        </Alert>
      ) : null}

      {held ? <ProofFirstAlert /> : null}

      {problem === null ? null : (
        <div ref={problemRef} tabIndex={-1} className="outline-none">
          {problem.kind === "refusal" ? (
            <RefusalAlert reason={problem.reason} />
          ) : (
            <Alert tone="error" className="text-start">
              {problem.kind === "photo"
                ? t(problem.key)
                : problem.kind === "reason"
                  ? t("reasonMissing")
                  : problem.kind === "photoMissing"
                    ? t("photoMissing")
                    : tp("refusal.reasonNoteRequired")}
            </Alert>
          )}
        </div>
      )}

      <Button type="submit" size="lg" fullWidth disabled={busy || preparing}>
        {busy ? t("sending") : locked ? tp("retry") : t("send")}
      </Button>
    </form>
  );
}

/** `missions/:id/collecte-impossible`: only for a pickup mission that has arrived (the API refuses it before). */
export function PickupFailedScreen() {
  const { id, mission } = useRouteMission();
  const locale = useLocale();
  const navigate = useNavigate();
  const notReady =
    mission !== undefined &&
    mission !== null &&
    (mission.kind !== "pickup" || mission.status !== "arrived");
  useEffect(() => {
    if (notReady) void navigate(`/${locale}/missions/${id}`, { replace: true });
  }, [notReady, navigate, locale, id]);
  return (
    <MissionGate mission={notReady ? undefined : mission}>
      {(m) => <FailForm mission={m} />}
    </MissionGate>
  );
}
