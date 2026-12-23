import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { FAILURE_REASONS, type FailureReason } from "@fastgo/domain";
import { Alert, Button, Checkbox, Field, Icon, Ltr, RadioCard, Textarea } from "@fastgo/ui";
import { uploadProblem, type ParcelProblem } from "@/components/delivery-memory";
import { useFlight } from "@/components/use-flight";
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
  | { kind: "reason" | "note" | "photoMissing" | "parcels" | "noRoom" }
  | null;

/**
 * AL14 (R501, R502, LIV-07, T18): the delivery cannot be done. Parcels (all not settled by default), a reason of the contract, a comment
 * for `other`, one photo of the place, the position when the phone gives it. A photo is usable once, so the same file is uploaded once
 * per parcel with its own key. No "tentative n sur 3" (R501 is two tries and the mission carries no count). LIV-10: without a network
 * answer (or while older actions wait) the photo and the declaration are kept on the phone and sent later.
 */
export function FailStep({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.deliveryFail");
  const td = useTranslations("driverApp.delivery");
  const tp = useTranslations("driverApp.pickup");
  const to = useTranslations("driverApp.offline");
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
  // The phone could not keep the declaration: the captured event is frozen until it is sent or kept.
  const [locked, setLocked] = useState(false);
  // One upload key and one photo id per parcel; kept so a retry of the event does not upload again.
  const keys = useRef<Record<string, string>>({});
  const photoIds = useRef<Record<string, string>>({});
  // The event as captured, its `photoId`s still the upload keys.
  const draft = useRef<{ failure: DeliveryFailure; photo: Blob } | null>(null);
  // The driver may leave the screen while it sends: a final refusal is then said on the parcel (`noteProblem`).
  const { mounted, fly } = useFlight(delivery, mission.id);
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
    if (draft.current !== null) {
      const retried = draft.current;
      return void fly(chosen, "pendingFailure", () => deliver(retried));
    }
    if (chosen.length === 0) return setProblem({ kind: "parcels" });
    if (reason === null) return setProblem({ kind: "reason" });
    if (reason === "other" && text.trim() === "") return setProblem({ kind: "note" });
    if (photo === null) return setProblem({ kind: "photoMissing" });
    // The time of the press, before anything is awaited.
    const occurredAt = new Date().toISOString();
    await fly(chosen, "pendingFailure", async () => {
      setBusy(true);
      setProblem(null);
      try {
        const position: ProofPosition | null = await currentPosition(5000);
        draft.current = {
          photo,
          failure: {
            eventId: crypto.randomUUID(),
            occurredAt,
            ...(position === null ? {} : { position }),
            parcels: chosen.map((parcelId) => ({
              parcelId,
              reasonCode: reason,
              ...(reason === "other" ? { reasonNote: text.trim() } : {}),
              photoId: (keys.current[parcelId] ??= crypto.randomUUID()),
              offlineFailedAttempts: delivery.wrongCount(mission.id, parcelId),
            })),
          },
        };
      } catch {
        setProblem({ kind: "refusal", reason: "unavailable" });
        setBusy(false);
        return;
      }
      await deliver(draft.current);
    });
  }

  function leftWith(problem: ParcelProblem, current: { failure: DeliveryFailure }) {
    if (mounted.current) return;
    for (const { parcelId } of current.failure.parcels)
      delivery.noteProblem({
        missionId: mission.id,
        parcelId,
        trackingCode: mission.trackingCode,
        action: "failure",
        problem,
      });
  }

  /** Null: every parcel's photo is uploaded. `later`: no answer. `refused`: final, the screen says why. */
  async function upload(current: {
    failure: DeliveryFailure;
    photo: Blob;
  }): Promise<null | "later" | "refused"> {
    for (const { parcelId, photoId: key } of current.failure.parcels) {
      if (photoIds.current[parcelId] !== undefined) continue;
      if (!delivery.active()) return "later";
      const up = await missionPort().uploadPhoto(mission.id, current.photo, key);
      if (!up.ok) {
        if (up.reason === "unavailable" || !delivery.active()) return "later";
        draft.current = null;
        setLocked(false);
        leftWith(uploadProblem(up.reason), current);
        setProblem(
          up.reason === "invalidPhoto"
            ? { kind: "photo", key: "photoInvalid" }
            : up.reason === "photoRefused"
              ? { kind: "photo", key: "photoRefused" }
              : up.reason === "missionEnded"
                ? { kind: "photo", key: "photoMissionEnded" }
                : { kind: "refusal", reason: up.reason },
        );
        return "refused";
      }
      photoIds.current[parcelId] = up.photoId;
    }
    return null;
  }

  /** LIV-10: the one photo and the declaration stay on the phone and are sent later, with the same keys and event. */
  async function keep(current: { failure: DeliveryFailure; photo: Blob }) {
    const file = crypto.randomUUID();
    const photos = current.failure.parcels.map((p) => ({
      key: p.photoId,
      file,
      bytes: current.photo.size,
      photoId: photoIds.current[p.parcelId] ?? null,
    }));
    const stored = await delivery.queueWithPhotos(
      {
        kind: "failure",
        missionId: mission.id,
        trackingCode: mission.trackingCode,
        failure: current.failure,
        photos,
      },
      photos.some((p) => p.photoId === null) ? [{ id: file, blob: current.photo }] : [],
    );
    if (!stored) {
      setLocked(true);
      setProblem({ kind: "noRoom" });
      leftWith({ kind: "photo", reason: "lost" }, current);
      return;
    }
    draft.current = null;
    if (!mounted.current) return;
    // Nothing left to hand over: like the online answer that ends the mission, back to the list (the mission leaves it once this is sent).
    if (delivery.isLast(mission, ...current.failure.parcels.map((p) => p.parcelId)))
      void navigate(`/${locale}/missions`, { state: { notice: "deliveryFailedKept" } });
    else void navigate(detail);
  }

  async function deliver(current: { failure: DeliveryFailure; photo: Blob }) {
    setBusy(true);
    setProblem(null);
    try {
      // LIV-10: nothing live may overtake an action that waits.
      if (!(await delivery.drain())) return await keep(current);
      const event = {
        ...current.failure,
        parcels: current.failure.parcels.map((p) => ({ ...p })),
      };
      let result;
      try {
        const uploaded = await upload(current);
        if (uploaded === "refused") return;
        if (uploaded === "later" || !delivery.active()) return await keep(current);
        for (const p of event.parcels) p.photoId = photoIds.current[p.parcelId] ?? "";
        result = await missionPort().deliveryFailed(mission.id, event);
      } catch {
        return await keep(current);
      }
      if (!delivery.active()) return await keep(current);
      noteServerTime(result.serverNow);
      if (result.ok) {
        draft.current = null;
        for (const p of event.parcels) {
          // The server counted the offline wrongs this event carried.
          delivery.reported(mission.id, p.parcelId, p.offlineFailedAttempts);
          delivery.settle(mission.id, p.parcelId, "failed");
        }
        void refresh();
        if (!mounted.current) return;
        if (result.mission.status === "finished")
          void navigate(`/${locale}/missions`, { state: { notice: "deliveryFailed" } });
        else void navigate(detail);
        return;
      }
      if (result.reason === "unavailable" || result.reason === "offline")
        return await keep(current);
      draft.current = null;
      setLocked(false);
      if (result.reason === "photoUsed") {
        keys.current = {};
        photoIds.current = {};
      }
      leftWith({ kind: "refusal", reason: result.reason }, current);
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
