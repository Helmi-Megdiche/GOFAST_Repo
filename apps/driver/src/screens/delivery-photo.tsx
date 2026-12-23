import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button, Icon } from "@fastgo/ui";
import { AgentPanel } from "@/components/agent-panel";
import { uploadProblem, type ParcelProblem } from "@/components/delivery-memory";
import { useFlight } from "@/components/use-flight";
import { DeliveryGate } from "@/components/delivery-gate";
import { useMissions } from "@/components/missions-provider";
import { BackLink, RefusalAlert, StepHeading } from "@/components/pickup-parts";
import { SignaturePad } from "@/components/signature-pad";
import {
  missionPort,
  type AgentValidation,
  type Mission,
  type MissionRefusal,
  type PhotoResult,
  type ProofInput,
  type ProofPosition,
} from "@/lib/data";
import { needsAgent, proofKinds, problemKey } from "@/lib/delivery-proof";
import { PHOTO_ACCEPT, preparePhoto } from "@/lib/photo";
import { currentPosition } from "@/lib/position";

type Problem =
  | { kind: "refusal"; reason: MissionRefusal }
  | { kind: "photo"; key: "photoInvalid" | "photoRefused" | "photoMissionEnded" }
  | { kind: "sig" | "photoMissing" | "noRoom" }
  | { kind: "rejected"; key: ReturnType<typeof problemKey> }
  // The agent's path: a time refusal cannot be answered with "enter the code", there is none.
  | { kind: "agentTime"; key: "timeOutOfWindow" | "clockUntrusted" }
  | null;
/** What was captured at the press: the same event, on the screen or in the queue. `signature` is null for a photo alone. */
type Draft = {
  eventId: string;
  occurredAt: string;
  photo: Blob;
  signature: Blob | null;
  position: ProofPosition | null;
};

/** R403: one short try for a position on a proof that does not need it; it never blocks the send. */
const BEST_EFFORT_POSITION_MS = 3000;

/**
 * AL11 (LIV-06, LIV-07, T16): the recipient has no code. Signature and photo (levels `codeOrPhotoWithPosition` and
 * `codeOrSignatureAndPhoto`), or a photo with the position when the level allows it and the phone gives one. At the cash-on-delivery
 * level, and for a parcel locked after wrong codes (R401), an agent validates by phone first (`AgentPanel`), then signature and photo,
 * never the photo alone.
 *
 * LIV-10: without a network answer (or while older actions wait) the images and the proof are kept on the phone and sent later; the
 * screen is left as the code screen leaves it. It stays only when the phone has no room to keep them.
 */
export function PhotoStep({ mission, parcelId }: { mission: Mission; parcelId: string }) {
  const t = useTranslations("driverApp.deliveryProof");
  const tp = useTranslations("driverApp.pickup");
  const to = useTranslations("driverApp.offline");
  const td = useTranslations("driverApp.delivery");
  const locale = useLocale();
  const navigate = useNavigate();
  const { noteServerTime, refresh, delivery } = useMissions();
  // R401: the parcel goes to an agent (found out here or on the code screen).
  const [gated, setGated] = useState(() => delivery.isLocked(mission.id, parcelId));
  // LIV-07: what the server holds (the mission item), or the answer of the ask before the next read brings it.
  const [answered, setAnswered] = useState<AgentValidation | null>(null);
  // The server refused a proof for lack of a validation: what was read before does not count.
  const [refused, setRefused] = useState(false);
  // The server says the parcel no longer waits to be handed over: nothing more can be sent from here.
  const [over, setOver] = useState(false);
  const onItem = mission.items.find((i) => i.parcelId === parcelId)?.agentValidation ?? null;
  const validation = refused ? null : onItem?.validatedAt ? onItem : (answered ?? onItem);
  const agentPath = needsAgent(mission.proofLevel, gated, onItem !== null || answered !== null);
  const waitingAgent = agentPath && !validation?.validatedAt;
  const canPhotoOnly = !agentPath && proofKinds(mission.proofLevel).includes("photo");
  const [position, setPosition] = useState<ProofPosition | null | "waiting">(
    canPhotoOnly ? "waiting" : null,
  );
  const [signed, setSigned] = useState(false);
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>(null);
  const [busy, setBusy] = useState(false);
  const [preparing, setPreparing] = useState(false);
  // The phone could not keep the proof: the captured event is frozen until it is sent or kept.
  const [locked, setLocked] = useState(false);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const keys = useRef({ photo: "", signature: "" });
  const ids = useRef<{ photo: string | null; signature: string | null }>({
    photo: null,
    signature: null,
  });
  const draft = useRef<Draft | null>(null);
  // The driver may leave the screen while it sends: a final refusal is then said on the parcel (`noteProblem`).
  const { mounted, fly } = useFlight(delivery, mission.id);
  const problemRef = useRef<HTMLDivElement>(null);
  const agentRef = useRef<HTMLDivElement>(null);
  const detail = `/${locale}/missions/${mission.id}`;
  // Photo only when the level allows it and the phone gave a position; otherwise the signature comes with the photo.
  const photoOnly = canPhotoOnly && position !== "waiting" && position !== null;

  useEffect(() => {
    if (!canPhotoOnly) return;
    let alive = true;
    void currentPosition(8000).then((p) => {
      if (alive) setPosition(p);
    });
    return () => {
      alive = false;
    };
  }, [canPhotoOnly]);

  useEffect(() => {
    if (photo === null) return;
    const url = URL.createObjectURL(photo);
    queueMicrotask(() => setPreview(url));
    return () => URL.revokeObjectURL(url);
  }, [photo]);

  useEffect(() => {
    if (problem !== null) problemRef.current?.focus();
  }, [problem]);

  useEffect(() => {
    if (refused) agentRef.current?.focus();
  }, [refused]);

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
    keys.current.photo = crypto.randomUUID();
    ids.current.photo = null;
    setProblem(null);
    setPhoto(ready);
  }

  const exportSignature = () =>
    new Promise<Blob | null>((resolve) => {
      if (canvas.current === null) return resolve(null);
      canvas.current.toBlob(resolve, "image/png");
    });

  function photoProblem(
    result: Exclude<Extract<PhotoResult, { ok: false }>, { reason: "unavailable" }>,
  ): Problem {
    switch (result.reason) {
      case "invalidPhoto":
        return { kind: "photo", key: "photoInvalid" };
      case "photoRefused":
        return { kind: "photo", key: "photoRefused" };
      case "missionEnded":
        return { kind: "photo", key: "photoMissionEnded" };
      default:
        return { kind: "refusal", reason: result.reason };
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || preparing || over) return;
    if (draft.current !== null) {
      const retried = draft.current;
      const ahead = delivery.drain();
      return void fly([parcelId], "pendingCheck", () =>
        delivery.liveProof(retried.occurredAt, () => deliver(retried, ahead)),
      );
    }
    if (waitingAgent) return;
    // R402: the time of this press, not of the photo (an offer accepted in between must not outdate the proof) nor of a retry (the
    // draft above keeps its own). On the agent's path the hand-over comes after the validation too.
    const pressedAt = new Date().toISOString();
    if (!photoOnly && !signed) return setProblem({ kind: "sig" });
    if (photo === null) return setProblem({ kind: "photoMissing" });
    setBusy(true);
    setProblem(null);
    // LIV-10: nothing live may overtake a proof that waits; asked first, so that it does not wait for this one. From this press until it
    // is answered or queued, the proof holds back the actions asked from now on (the offer alert).
    const ahead = delivery.drain();
    await fly([parcelId], "pendingCheck", () =>
      delivery.liveProof(pressedAt, () => capture(photo, pressedAt, ahead)),
    );
  }

  /** Builds the event of this press and sends it. */
  async function capture(photo: Blob, pressedAt: string, ahead: Promise<boolean>) {
    try {
      let signature: Blob | null = null;
      if (!photoOnly) {
        signature = await exportSignature();
        if (signature === null) {
          setProblem({ kind: "sig" });
          setBusy(false);
          return;
        }
        keys.current.signature ||= crypto.randomUUID();
      }
      // The position is optional off the photo kind: the one reading of the screen, else one short try.
      const here =
        typeof position === "object" && position !== null
          ? position
          : canPhotoOnly
            ? null
            : await currentPosition(BEST_EFFORT_POSITION_MS);
      draft.current = {
        eventId: crypto.randomUUID(),
        occurredAt: pressedAt,
        photo,
        signature,
        position: here,
      };
    } catch {
      setProblem({ kind: "refusal", reason: "unavailable" });
      setBusy(false);
      return;
    }
    await deliver(draft.current, ahead);
  }

  /** The proof with `signature` and `photo` standing for their ids: the server's, or the upload keys while queued. */
  const proofOf = (current: Draft, ids: { photo: string; signature: string }): ProofInput =>
    current.signature === null
      ? { kind: "photo", photoId: ids.photo }
      : { kind: "signatureAndPhoto", signaturePhotoId: ids.signature, photoId: ids.photo };

  function leftWith(problem: ParcelProblem, current: Draft) {
    if (mounted.current) return;
    delivery.noteProblem({
      missionId: mission.id,
      parcelId,
      trackingCode: mission.trackingCode,
      action: "proof",
      proof: current.signature === null ? "photo" : "signatureAndPhoto",
      problem,
    });
  }

  /** Null: uploaded. `later`: no answer, keep it on the phone. `refused`: final, the screen says why. */
  async function upload(current: Draft): Promise<null | "later" | "refused"> {
    for (const which of ["photo", "signature"] as const) {
      const blob = current[which];
      if (blob === null || ids.current[which] !== null) continue;
      if (!delivery.active()) return "later";
      const up = await missionPort().uploadPhoto(mission.id, blob, keys.current[which]);
      if (!up.ok) {
        if (up.reason === "unavailable" || !delivery.active()) return "later";
        draft.current = null;
        setLocked(false);
        setProblem(photoProblem({ ok: false, reason: up.reason }));
        leftWith(uploadProblem(up.reason), current);
        return "refused";
      }
      ids.current[which] = up.photoId;
    }
    return null;
  }

  /** LIV-10: the images and the proof stay on the phone and are sent later, with the same keys and event. */
  async function keep(current: Draft) {
    const files: { id: string; blob: Blob }[] = [];
    const entry = (blob: Blob, key: string, photoId: string | null) => {
      const file = crypto.randomUUID();
      // Already on the server: nothing to keep.
      if (photoId === null) files.push({ id: file, blob });
      return { key, file, bytes: blob.size, photoId };
    };
    const photos = [
      ...(current.signature === null
        ? []
        : [entry(current.signature, keys.current.signature, ids.current.signature)]),
      entry(current.photo, keys.current.photo, ids.current.photo),
    ];
    const stored = await delivery.queueWithPhotos(
      {
        kind: "proof",
        missionId: mission.id,
        parcelId,
        trackingCode: mission.trackingCode,
        request: {
          eventId: current.eventId,
          occurredAt: current.occurredAt,
          clientSentAt: current.occurredAt,
          proof: proofOf(current, keys.current),
          ...(current.position === null ? {} : { position: current.position }),
        },
        photos,
      },
      files,
    );
    if (!stored) {
      setLocked(true);
      setProblem({ kind: "noRoom" });
      leftWith({ kind: "photo", reason: "lost" }, current);
      return;
    }
    draft.current = null;
    const last = delivery.isLast(mission, parcelId);
    // LIV-08: the cash of the last parcel is in the driver's hands now; its entry waits behind the proof.
    if (last && mission.cashMillimes !== null) {
      const due = delivery.finish(mission.id, {
        trackingCode: mission.trackingCode,
        at: current.occurredAt,
        cashMillimes: mission.cashMillimes,
      });
      if (delivery.active() && (due || mounted.current))
        void navigate(`${detail}/especes`, { replace: true });
    } else if (mounted.current) void navigate(detail, { replace: true });
  }

  async function deliver(current: Draft, ahead: Promise<boolean>) {
    setBusy(true);
    setProblem(null);
    try {
      if (!(await ahead)) return await keep(current);
      let out;
      try {
        const uploaded = await upload(current);
        if (uploaded === "refused") return;
        if (uploaded === "later" || !delivery.active()) return await keep(current);
        out = await missionPort().submitProof(mission.id, parcelId, {
          eventId: current.eventId,
          occurredAt: current.occurredAt,
          clientSentAt: new Date().toISOString(),
          proof: proofOf(current, {
            photo: ids.current.photo ?? "",
            signature: ids.current.signature ?? "",
          }),
          ...(current.position === null ? {} : { position: current.position }),
        });
      } catch {
        return await keep(current);
      }
      if (!delivery.active()) return await keep(current);
      noteServerTime(out.serverNow);
      if (!out.ok && (out.reason === "unavailable" || out.reason === "offline"))
        return await keep(current);
      // A final answer: the next press is a new event.
      draft.current = null;
      setLocked(false);
      if (out.ok && out.status === "verified") {
        delivery.settle(mission.id, parcelId, "handedOver");
        if (out.missionStatus === "finished") {
          const due = delivery.finish(mission.id, {
            trackingCode: mission.trackingCode,
            at: current.occurredAt,
            cashMillimes: mission.cashMillimes,
          });
          // LIV-08: a mission with cash goes through AL12 before AL13.
          // Left meanwhile: only the cash still to enter calls the driver back.
          if (mounted.current || (due && mission.cashMillimes !== null))
            void navigate(`${detail}/${mission.cashMillimes === null ? "termine" : "especes"}`, {
              replace: true,
            });
        } else if (mounted.current) void navigate(detail, { replace: true });
        void refresh();
        return;
      }
      if (out.ok) {
        // 200 `rejected`: the server stored the proof and used both images, so the next send needs fresh uploads.
        ids.current = { photo: null, signature: null };
        keys.current = { photo: crypto.randomUUID(), signature: crypto.randomUUID() };
        setProblem(
          agentPath && (out.reason === "timeOutOfWindow" || out.reason === "clockUntrusted")
            ? { kind: "agentTime", key: out.reason }
            : {
                kind: "rejected",
                key: problemKey(
                  { kind: "rejected", reason: out.reason ?? "stateChanged" },
                  "proof",
                  current.signature === null ? "photo" : "signatureAndPhoto",
                ),
              },
        );
        leftWith({ kind: "rejected", reason: out.reason ?? "stateChanged" }, current);
        if (out.reason === "missionEnded" || out.reason === "stateChanged") setOver(true);
        void refresh();
        return;
      }
      leftWith({ kind: "refusal", reason: out.reason }, current);
      // The server wants an agent: the panel shows, the signature and the photo stay (a refusal used neither).
      if (out.reason === "agentRequired" || (out.reason === "proofKindNotAllowed" && agentPath)) {
        if (out.reason === "agentRequired") {
          delivery.lock(mission.id, parcelId);
          setGated(true);
        }
        setAnswered(null);
        // Nothing to say "again" when the driver had never asked: the panel's own sentence is enough.
        setRefused(validation !== null);
        void refresh();
        return;
      }
      if (out.reason === "photoUsed") {
        ids.current = { photo: null, signature: null };
        keys.current = { photo: crypto.randomUUID(), signature: crypto.randomUUID() };
      }
      const reason: MissionRefusal =
        out.reason === "codeInvalid" ||
        out.reason === "positionRequired" ||
        out.reason === "proofKindNotAllowed"
          ? "invalidRequest"
          : out.reason;
      setProblem({ kind: "refusal", reason });
    } catch {
      setProblem({ kind: "refusal", reason: "unavailable" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      noValidate
      className="flex flex-col gap-5 px-4 py-4"
    >
      <BackLink to={over ? detail : `${detail}/remise/${parcelId}`}>
        {over ? td("title") : t("backToCode")}
      </BackLink>
      <StepHeading>
        {agentPath ? t("noCode") : photoOnly ? t("titlePhoto") : t("title")}
      </StepHeading>

      {agentPath && !over ? (
        <div ref={agentRef} tabIndex={-1} className="outline-none">
          <AgentPanel
            missionId={mission.id}
            parcelId={parcelId}
            locked={gated || mission.proofLevel !== "codeOrAgentPhoneWithSignatureAndPhoto"}
            validation={validation}
            refused={refused}
            onAsked={(next) => {
              setRefused(false);
              setAnswered(next);
            }}
          />
        </div>
      ) : null}

      {canPhotoOnly ? (
        <p role="status" className="text-sm text-muted">
          {position === "waiting"
            ? t("positionWaiting")
            : position === null
              ? t("positionNone")
              : t("positionOk")}
        </p>
      ) : null}

      {photoOnly ? null : (
        <section aria-labelledby="sig-title" className="flex flex-col gap-2">
          <h2 id="sig-title" className="font-semibold">
            {t("sigTitle")}
          </h2>
          <SignaturePad
            canvasRef={canvas}
            signed={signed}
            onSignedChange={setSigned}
            disabled={locked || busy || over}
          />
        </section>
      )}

      <div className="flex flex-col gap-2">
        <h2 className="font-semibold">{t("photoTitle")}</h2>
        <input
          id="delivery-photo"
          type="file"
          accept={PHOTO_ACCEPT}
          capture="environment"
          disabled={locked || busy || over}
          aria-required
          onChange={(event) => void choosePhoto(event)}
          className="peer sr-only"
        />
        <label
          htmlFor="delivery-photo"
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

      {problem === null ? null : (
        <div ref={problemRef} tabIndex={-1} className="outline-none">
          {problem.kind === "refusal" ? (
            <RefusalAlert reason={problem.reason} />
          ) : problem.kind === "rejected" ? (
            <Alert tone="error" className="text-start">
              {td(`problem.${problem.key}`)}
            </Alert>
          ) : problem.kind === "agentTime" ? (
            <Alert tone="error" className="text-start">
              {t(`agent.${problem.key}`)}
            </Alert>
          ) : (
            <Alert tone="error" className="text-start">
              {problem.kind === "noRoom"
                ? to("noRoom")
                : problem.kind === "photo"
                  ? t(problem.key)
                  : problem.kind === "sig"
                    ? t("sigMissing")
                    : t("photoMissing")}
            </Alert>
          )}
        </div>
      )}

      {over ? null : (
        <Button
          type="submit"
          size="lg"
          fullWidth
          disabled={
            busy ||
            preparing ||
            (canPhotoOnly && position === "waiting") ||
            (waitingAgent && !locked)
          }
        >
          {busy
            ? t("sending")
            : locked
              ? tp("retry")
              : waitingAgent
                ? t("agent.waiting")
                : t("send")}
        </Button>
      )}
    </form>
  );
}

/** `missions/:id/remise/:parcelId/photo`. */
export function DeliveryPhotoScreen() {
  return (
    <DeliveryGate withParcel>
      {(mission, parcelId) => <PhotoStep mission={mission} parcelId={parcelId} />}
    </DeliveryGate>
  );
}
