import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { FAILURE_REASONS, type FailureReason } from "@fastgo/domain";
import { Alert, Checkbox, Field, Icon, Ltr, RadioCard, Textarea } from "@fastgo/ui";
import { BackArrow, TitleBar } from "@/components/title-bar";
import { BigButton } from "@/components/big-button";
import { STEP_BODY, StepFoot } from "@/components/step-foot";
import { useLeft } from "@/components/use-left";
import { DeliveryGate } from "@/components/delivery-gate";
import { useMissions } from "@/components/missions-provider";
import { RefusalAlert } from "@/components/pickup-parts";
import type { Mission, MissionRefusal } from "@/lib/data";
import type { Outcome } from "@/lib/delivery-sender";
import { missionEndOf, parcelStateOf } from "@/lib/parcel-state";
import { PHOTO_ACCEPT, preparePhoto } from "@/lib/photo";
import { currentPosition } from "@/lib/position";
import { serverClock } from "@/lib/server-clock";

type Problem =
  | { kind: "refusal"; reason: MissionRefusal }
  | { kind: "photo"; key: "photoInvalid" | "photoRefused" | "photoMissionEnded" }
  | { kind: "reason" | "note" | "photoMissing" | "parcels" | "noRoom" | "alreadyWaiting" }
  | null;

/**
 * AL14 (R501, R502, LIV-07, T18): the delivery cannot be done. Parcels (all not settled by default), a reason of the contract, a comment
 * for `other`, one photo of the place, the position when the phone gives it. A photo is usable once, so the same file is uploaded once
 * per parcel with its own key. No "tentative n sur 3" (R501 is two tries and the mission carries no count). LIV-10: the sender
 * (`lib/delivery-sender.ts`) keeps the photo and the declaration at the press; without an answer they are sent later.
 */
export function FailStep({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.deliveryFail");
  const td = useTranslations("driverApp.delivery");
  const tp = useTranslations("driverApp.pickup");
  const to = useTranslations("driverApp.offline");
  const locale = useLocale();
  const navigate = useNavigate();
  const { delivery } = useMissions();
  const open = mission.items.filter((i) => parcelStateOf(delivery, mission.id, i) === "inTransit");
  const [chosen, setChosen] = useState<string[]>(() => open.map((i) => i.parcelId));
  const [reason, setReason] = useState<FailureReason | null>(null);
  const [text, setText] = useState("");
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>(null);
  const [busy, setBusy] = useState(false);
  const [preparing, setPreparing] = useState(false);
  // Two changes can arrive before the screen draws again: `preparing` would still read false.
  const choosing = useRef(false);
  // The phone could not keep the photo: the declaration waits in the queue, and the button waits for it again.
  const [kept, setKept] = useState<string | null>(null);
  const locked = kept !== null;
  // One upload key per parcel, and the server's photo id once uploaded: the next event does not upload it again.
  const keys = useRef<Record<string, string>>({});
  const photoIds = useRef<Record<string, string>>({});
  const left = useLeft();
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
    if (ready === null) return setProblem({ kind: "photo", key: "photoInvalid" });
    keys.current = {};
    photoIds.current = {};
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
      return answer(await delivery.wait(kept, { left: signal, mission: missionEndOf(mission) }));
    }
    if (chosen.length === 0) return setProblem({ kind: "parcels" });
    if (reason === null) return setProblem({ kind: "reason" });
    if (reason === "other" && text.trim() === "") return setProblem({ kind: "note" });
    if (photo === null) return setProblem({ kind: "photoMissing" });
    const occurredAt = serverClock.press();
    setBusy(true);
    setProblem(null);
    const file = crypto.randomUUID();
    const parcels = chosen.map((parcelId) => ({
      parcelId,
      reasonCode: reason,
      ...(reason === "other" ? { reasonNote: text.trim() } : {}),
      photoId: (keys.current[parcelId] ??= crypto.randomUUID()),
      offlineFailedAttempts: delivery.wrongCount(mission.id, parcelId),
    }));
    const photos = parcels.map((p) => ({
      key: p.photoId,
      file,
      bytes: photo.size,
      photoId: photoIds.current[p.parcelId] ?? null,
    }));
    answer(
      await delivery.submit(
        {
          kind: "failure",
          missionId: mission.id,
          trackingCode: mission.trackingCode,
          failure: { eventId: crypto.randomUUID(), occurredAt, parcels },
          photos,
        },
        {
          files: photos.some((p) => p.photoId === null) ? [{ id: file, blob: photo }] : [],
          position: currentPosition(5000),
          left: signal,
          mission: missionEndOf(mission),
        },
      ),
    );
  }

  function answer(out: Outcome) {
    const signal = left();
    setBusy(false);
    switch (out.kind) {
      case "done":
        if (signal.aborted) return;
        // A parcel of the mission was handed over before: its cash is asked (AL12).
        if (out.due) void navigate(`${detail}/especes`, { replace: true });
        else if (out.missionStatus === "finished")
          void navigate(`/${locale}/missions`, { state: { notice: "deliveryFailed" } });
        else void navigate(detail);
        return;
      case "kept":
        if (!out.durable) {
          setKept(out.id);
          setProblem({ kind: "noRoom" });
          void out.later?.then(answer);
          return;
        }
        if (signal.aborted) return;
        // Nothing left to hand over: like the online answer that ends the mission, back to the list (the mission leaves it once sent).
        if (out.last)
          void navigate(`/${locale}/missions`, { state: { notice: "deliveryFailedKept" } });
        else void navigate(detail);
        return;
      case "waiting": {
        if (signal.aborted) return;
        // #490: another tab declared or handed over some of them. They leave the choice; the others are still to declare.
        const waits = (id: string) => out.parcelIds.includes(id);
        if (open.every((i) => waits(i.parcelId))) {
          void navigate(detail);
          return;
        }
        setChosen((c) => c.filter((id) => !waits(id)));
        setProblem({ kind: "alreadyWaiting" });
        return;
      }
      case "gone":
        if (!signal.aborted) void navigate(detail);
        return;
      case "refused":
        break;
      default:
        return;
    }
    setKept(null);
    for (const [parcelId, key] of Object.entries(keys.current)) {
      const uploaded = out.photos.find((p) => p.key === key)?.photoId;
      if (uploaded) photoIds.current[parcelId] = uploaded;
    }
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
    if (out.reason === "photoUsed") {
      keys.current = {};
      photoIds.current = {};
    }
    // A failed delivery has no 200 `rejected`, and no code refusal.
    setProblem({ kind: "refusal", reason: out.reason as MissionRefusal });
  }

  const off = locked || busy;
  return (
    <form onSubmit={(event) => void submit(event)} noValidate className={STEP_BODY}>
      <TitleBar focusKey="fail" back={<BackArrow to={detail} label={td("title")} />}>
        {t("title")}
      </TitleBar>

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

      <StepFoot>
        {problem === null ? null : (
          <div ref={problemRef} tabIndex={-1} className="outline-none">
            {problem.kind === "refusal" ? (
              <RefusalAlert reason={problem.reason} />
            ) : (
              <Alert tone="error" className="text-start">
                {problem.kind === "noRoom"
                  ? to("noRoom")
                  : problem.kind === "alreadyWaiting"
                    ? t("alreadyWaiting")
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

        <BigButton type="submit" disabled={busy || preparing}>
          {busy ? t("sending") : locked ? tp("retry") : t("send")}
        </BigButton>
      </StepFoot>
    </form>
  );
}

/** `missions/:id/echec`. */
export function DeliveryFailedScreen() {
  return (
    <DeliveryGate withParcel={false}>{(mission) => <FailStep mission={mission} />}</DeliveryGate>
  );
}
