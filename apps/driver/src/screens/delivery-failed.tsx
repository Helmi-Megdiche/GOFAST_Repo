import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { FAILURE_REASONS, type FailureReason } from "@fastgo/domain";
import { Alert, Button, Checkbox, Field, Icon, Ltr, RadioCard, Textarea } from "@fastgo/ui";
import { DeliveryGate } from "@/components/delivery-gate";
import { useMissions } from "@/components/missions-provider";
import { BackLink, RefusalAlert, StepHeading } from "@/components/pickup-parts";
import {
  missionPort,
  type DeliveryFailure,
  type Mission,
  type MissionRefusal,
  type ProofPosition,
} from "@/lib/data";
import { PHOTO_ACCEPT, preparePhoto } from "@/lib/photo";
import { currentPosition } from "@/lib/position";

type Problem =
  | { kind: "refusal"; reason: MissionRefusal }
  | { kind: "photo"; key: "photoInvalid" | "photoRefused" | "photoMissionEnded" }
  | { kind: "reason" | "note" | "photoMissing" | "parcels" }
  | null;

/**
 * AL14 (R501, R502, LIV-07, T18): the delivery cannot be done. Parcels (all not settled by default), a reason of the contract, a comment
 * for `other`, one photo of the place, the position when the phone gives it. A photo is usable once, so the same file is uploaded once
 * per parcel with its own key. No "tentative n sur 3" (R501 is two tries and the mission carries no count).
 */
export function FailStep({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.deliveryFail");
  const td = useTranslations("driverApp.delivery");
  const tp = useTranslations("driverApp.pickup");
  const locale = useLocale();
  const navigate = useNavigate();
  const { noteServerTime, refresh, delivery } = useMissions();
  const open = mission.items.filter(
    (i) => delivery.parcelState(mission.id, i.parcelId) === "inTransit",
  );
  const [chosen, setChosen] = useState<string[]>(() => open.map((i) => i.parcelId));
  const [reason, setReason] = useState<FailureReason | null>(null);
  const [text, setText] = useState("");
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>(null);
  const [busy, setBusy] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [locked, setLocked] = useState(false);
  // One upload key and one photo id per parcel; kept so a retry of the event does not upload again.
  const keys = useRef<Record<string, string>>({});
  const photoIds = useRef<Record<string, string>>({});
  const pending = useRef<DeliveryFailure | null>(null);
  const problemRef = useRef<HTMLDivElement>(null);
  const detail = `/${locale}/missions/${mission.id}`;

  useEffect(() => {
    if (photo === null) return;
    const url = URL.createObjectURL(photo);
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
    if (ready === null) return setProblem({ kind: "photo", key: "photoInvalid" });
    keys.current = {};
    photoIds.current = {};
    setProblem(null);
    setPhoto(ready);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || preparing) return;
    if (pending.current !== null) return void sendEvent(pending.current);
    if (chosen.length === 0) return setProblem({ kind: "parcels" });
    if (reason === null) return setProblem({ kind: "reason" });
    if (reason === "other" && text.trim() === "") return setProblem({ kind: "note" });
    if (photo === null) return setProblem({ kind: "photoMissing" });
    setBusy(true);
    setProblem(null);
    try {
      for (const parcelId of chosen) {
        if (photoIds.current[parcelId] !== undefined) continue;
        keys.current[parcelId] ??= crypto.randomUUID();
        const up = await missionPort().uploadPhoto(mission.id, photo, keys.current[parcelId]);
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
                      reason: up.reason === "unavailable" ? "offline" : up.reason,
                    },
          );
          setBusy(false);
          return;
        }
        photoIds.current[parcelId] = up.photoId;
      }
      const position: ProofPosition | null = await currentPosition(5000);
      pending.current = {
        eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(),
        ...(position === null ? {} : { position }),
        parcels: chosen.map((parcelId) => ({
          parcelId,
          reasonCode: reason,
          ...(reason === "other" ? { reasonNote: text.trim() } : {}),
          photoId: photoIds.current[parcelId] ?? "",
          offlineFailedAttempts: delivery.wrongCount(mission.id, parcelId),
        })),
      };
    } catch {
      setProblem({ kind: "refusal", reason: "unavailable" });
      setBusy(false);
      return;
    }
    await sendEvent(pending.current);
  }

  async function sendEvent(event: DeliveryFailure) {
    setLocked(true);
    setBusy(true);
    setProblem(null);
    try {
      const result = await missionPort().deliveryFailed(mission.id, event);
      noteServerTime(result.serverNow);
      if (result.ok) {
        for (const p of event.parcels) {
          // The server counted the offline wrongs this event carried.
          delivery.reported(mission.id, p.parcelId, p.offlineFailedAttempts);
          delivery.settle(mission.id, p.parcelId, "failed");
        }
        if (result.mission.status === "finished")
          void navigate(`/${locale}/missions`, { state: { notice: "deliveryFailed" } });
        else void navigate(detail);
        void refresh();
        return;
      }
      if (result.reason !== "unavailable" && result.reason !== "offline") {
        pending.current = null;
        setLocked(false);
      }
      if (result.reason === "photoUsed") {
        keys.current = {};
        photoIds.current = {};
      }
      setProblem({ kind: "refusal", reason: result.reason });
    } catch {
      setProblem({ kind: "refusal", reason: "unavailable" });
    } finally {
      setBusy(false);
    }
  }

  const off = locked || busy;
  return (
    <form
      onSubmit={(event) => void submit(event)}
      noValidate
      className="flex flex-col gap-5 px-4 py-4"
    >
      <BackLink to={detail}>{td("title")}</BackLink>
      <StepHeading>{t("title")}</StepHeading>

      <fieldset className="flex flex-col gap-2">
        <legend className="pb-2 font-semibold">{t("parcels")}</legend>
        {open.map((item) => (
          <Checkbox
            key={item.parcelId}
            disabled={off}
            checked={chosen.includes(item.parcelId)}
            onChange={(event) =>
              setChosen((c) =>
                event.target.checked ? [...c, item.parcelId] : c.filter((x) => x !== item.parcelId),
              )
            }
            label={<Ltr mono>{item.barcode}</Ltr>}
          />
        ))}
      </fieldset>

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
            disabled={off}
            title={t(`reason.${code}`)}
          />
        ))}
      </fieldset>

      {reason === "other" ? (
        <Field
          label={t("note")}
          required
          error={problem?.kind === "note" ? tp("refusal.reasonNoteRequired") : undefined}
        >
          <Textarea disabled={off} value={text} onChange={(event) => setText(event.target.value)} />
        </Field>
      ) : null}

      <div className="flex flex-col gap-2">
        <input
          id="delivery-fail-photo"
          type="file"
          accept={PHOTO_ACCEPT}
          capture="environment"
          disabled={off}
          aria-required
          onChange={(event) => void choosePhoto(event)}
          className="peer sr-only"
        />
        <label
          htmlFor="delivery-fail-photo"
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

      <p className="text-sm text-muted">{t("position")}</p>

      {locked ? (
        <Alert tone="warning" className="text-start">
          {tp("pendingLocked")}
        </Alert>
      ) : null}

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
                    : problem.kind === "parcels"
                      ? t("parcelsMissing")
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

/** `missions/:id/echec`. */
export function DeliveryFailedScreen() {
  return (
    <DeliveryGate withParcel={false}>{(mission) => <FailStep mission={mission} />}</DeliveryGate>
  );
}
