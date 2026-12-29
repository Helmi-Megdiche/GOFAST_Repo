import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { FAILURE_REASONS, type FailureReason } from "@fastgo/domain";
import { Alert, Field, Icon, RadioCard, Textarea } from "@fastgo/ui";
import { BackArrow, TitleBar } from "@/components/title-bar";
import { BigButton } from "@/components/big-button";
import { STEP_BODY, StepFoot } from "@/components/step-foot";
import { useMissions } from "@/components/missions-provider";
import { useLeft } from "@/components/use-left";
import { MissionGate, RefusalAlert, useRouteMission } from "@/components/pickup-parts";
import type { Mission, MissionRefusal } from "@/lib/data";
import type { Outcome } from "@/lib/delivery-sender";
import { PHOTO_ACCEPT, preparePhoto } from "@/lib/photo";
import { serverClock } from "@/lib/server-clock";

type Problem =
  | { kind: "refusal"; reason: MissionRefusal }
  | { kind: "photo"; key: "photoInvalid" | "photoRefused" | "photoMissionEnded" }
  | { kind: "reason" | "note" | "photoMissing" | "noRoom" }
  | null;

/**
 * AL08 (R502, LIV-05): the pickup cannot be done. A reason of the contract, a comment for `other`, and a photo, then `pickupFailed`.
 * LIV-10: the sender keeps the photo and the declaration at the press; without an answer they are sent later.
 * `onSending`: the mission may already show as finished, the screen stays.
 */
export function FailForm({
  mission,
  onSending = () => {},
}: {
  mission: Mission;
  onSending?: (sending: boolean) => void;
}) {
  const t = useTranslations("driverApp.pickupFail");
  const tp = useTranslations("driverApp.pickup");
  const to = useTranslations("driverApp.offline");
  const locale = useLocale();
  const navigate = useNavigate();
  const { delivery } = useMissions();
  const left = useLeft();
  const [reason, setReason] = useState<FailureReason | null>(null);
  const [text, setText] = useState("");
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>(null);
  const [busy, setBusy] = useState(false);
  const [preparing, setPreparing] = useState(false);
  // One key per chosen photo; the photo id is kept once stored, so the next event does not upload it again.
  const photoKey = useRef<string>("");
  const photoId = useRef<string | null>(null);
  // The phone could not keep the photo: the declaration waits in the queue, and the button waits for it again.
  const [kept, setKept] = useState<string | null>(null);
  const locked = kept !== null;
  // Two changes can arrive before the screen draws again: `preparing` would still read false.
  const choosing = useRef(false);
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
    if (file === undefined || choosing.current) return;
    choosing.current = true;
    setPreparing(true);
    let ready: Blob | null;
    try {
      ready = await preparePhoto(file);
    } finally {
      choosing.current = false;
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
    if (busy || preparing) return;
    const signal = left();
    if (kept !== null) {
      setBusy(true);
      setProblem(null);
      return answer(await delivery.wait(kept, { left: signal }));
    }
    if (reason === null) return setProblem({ kind: "reason" });
    if (reason === "other" && text.trim() === "") return setProblem({ kind: "note" });
    if (photo === null) return setProblem({ kind: "photoMissing" });
    onSending(true);
    setBusy(true);
    setProblem(null);
    const file = crypto.randomUUID();
    const key = photoKey.current;
    answer(
      await delivery.submit(
        {
          kind: "pickupFailure",
          missionId: mission.id,
          trackingCode: mission.trackingCode,
          failure: {
            eventId: crypto.randomUUID(),
            occurredAt: serverClock.press(),
            reasonCode: reason,
            ...(reason === "other" ? { reasonNote: text.trim() } : {}),
            photoId: key,
          },
          photos: [{ key, file, bytes: photo.size, photoId: photoId.current }],
        },
        {
          files: photoId.current === null ? [{ id: file, blob: photo }] : [],
          left: signal,
        },
      ),
    );
  }

  function answer(out: Outcome) {
    const signal = left();
    setBusy(false);
    switch (out.kind) {
      case "done":
        if (!signal.aborted)
          void navigate(`/${locale}/missions`, { state: { notice: "pickupFailed" } });
        return;
      case "kept":
        if (!out.durable) {
          setKept(out.id);
          setProblem({ kind: "noRoom" });
          void out.later?.then(answer);
          return;
        }
        if (!signal.aborted)
          void navigate(`/${locale}/missions`, { state: { notice: "pickupFailedKept" } });
        return;
      case "waiting":
      case "gone":
        // Another tab has it: the mission screen says what waits.
        if (!signal.aborted) void navigate(`/${locale}/missions/${mission.id}`, { replace: true });
        return;
      case "refused":
        break;
      default:
        return;
    }
    onSending(false);
    setKept(null);
    const uploaded = out.photos[0]?.photoId;
    if (uploaded) photoId.current = uploaded;
    if (out.stage === "upload") {
      setProblem(
        out.reason === "invalidPhoto"
          ? { kind: "photo", key: "photoInvalid" }
          : out.reason === "photoRefused" || out.reason === "lost"
            ? { kind: "photo", key: "photoRefused" }
            : out.reason === "missionEnded"
              ? { kind: "photo", key: "photoMissionEnded" }
              : { kind: "refusal", reason: out.reason },
      );
      return;
    }
    // The photo is single use: after a refusal about it, a new upload (new key) is needed.
    if (out.reason === "photoUsed") {
      photoId.current = null;
      photoKey.current = crypto.randomUUID();
    }
    setProblem({ kind: "refusal", reason: out.reason as MissionRefusal });
  }

  const noteError = problem?.kind === "note";
  return (
    <form onSubmit={(event) => void submit(event)} noValidate className={STEP_BODY}>
      <TitleBar
        focusKey="fail"
        back={<BackArrow to={`/${locale}/missions/${mission.id}`} label={tp("title")} />}
      >
        {t("title")}
      </TitleBar>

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

      <StepFoot>
        {problem === null ? null : (
          <div ref={problemRef} tabIndex={-1} className="outline-none">
            {problem.kind === "refusal" ? (
              <RefusalAlert reason={problem.reason} />
            ) : (
              <Alert tone="error" className="text-start">
                {problem.kind === "noRoom"
                  ? to("noRoom")
                  : problem.kind === "photo"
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

        <BigButton type="submit" disabled={busy || preparing}>
          {busy ? t("sending") : locked ? tp("retry") : t("send")}
        </BigButton>
      </StepFoot>
    </form>
  );
}

/** `missions/:id/collecte-impossible`: only for a pickup mission that has arrived (the API refuses it before). */
export function PickupFailedScreen() {
  const { id, mission } = useRouteMission();
  const locale = useLocale();
  const navigate = useNavigate();
  const [sending, setSending] = useState(false);
  const notReady =
    !sending &&
    mission !== undefined &&
    mission !== null &&
    (mission.kind !== "pickup" || mission.status !== "arrived");
  useEffect(() => {
    if (notReady) void navigate(`/${locale}/missions/${id}`, { replace: true });
  }, [notReady, navigate, locale, id]);
  return (
    <MissionGate mission={notReady ? undefined : mission}>
      {(m) => <FailForm mission={m} onSending={setSending} />}
    </MissionGate>
  );
}
