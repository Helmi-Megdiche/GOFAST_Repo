import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Icon } from "@fastgo/ui";
import { BackArrow, TitleBar } from "@/components/title-bar";
import { BigButton } from "@/components/big-button";
import { STEP_BODY, StepFoot } from "@/components/step-foot";
import { AgentPanel } from "@/components/agent-panel";
import { useLeft } from "@/components/use-left";
import { DeliveryGate } from "@/components/delivery-gate";
import { useMissions } from "@/components/missions-provider";
import { RefusalAlert } from "@/components/pickup-parts";
import { SignaturePad } from "@/components/signature-pad";
import type {
  AgentValidation,
  Mission,
  MissionRefusal,
  PhotoRefusal,
  ProofPosition,
} from "@/lib/data";
import type { Outcome } from "@/lib/delivery-sender";
import { needsAgent, proofKinds, problemKey } from "@/lib/delivery-proof";
import { missionEndOf } from "@/lib/parcel-state";
import { PHOTO_ACCEPT, preparePhoto } from "@/lib/photo";
import { currentPosition } from "@/lib/position";
import { serverClock } from "@/lib/server-clock";

type Problem =
  | { kind: "refusal"; reason: MissionRefusal }
  | { kind: "photo"; key: "photoInvalid" | "photoRefused" | "photoMissionEnded" }
  | { kind: "sig" | "photoMissing" | "noRoom" }
  | { kind: "rejected"; key: ReturnType<typeof problemKey> }
  // The agent's path: a time refusal cannot be answered with "enter the code", there is none.
  | { kind: "agentTime"; key: "timeOutOfWindow" | "clockUntrusted" }
  | null;
/** R403: one short try for a position on a proof that does not need it; it never blocks the send. */
const BEST_EFFORT_POSITION_MS = 3000;

/**
 * AL11 (LIV-06, LIV-07, T16): the recipient has no code. Signature and photo (levels `codeOrPhotoWithPosition` and
 * `codeOrSignatureAndPhoto`), or a photo with the position when the level allows it and the phone gives one. At the cash-on-delivery
 * level, and for a parcel locked after wrong codes (R401), an agent validates by phone first (`AgentPanel`), then signature and photo,
 * never the photo alone.
 *
 * LIV-10: the sender (`lib/delivery-sender.ts`) keeps the images and the proof at the press and sends them; without an answer the screen
 * is left as the code screen leaves it. It stays only when the phone has no room to keep them.
 */
export function PhotoStep({ mission, parcelId }: { mission: Mission; parcelId: string }) {
  const t = useTranslations("driverApp.deliveryProof");
  const tp = useTranslations("driverApp.pickup");
  const to = useTranslations("driverApp.offline");
  const td = useTranslations("driverApp.delivery");
  const locale = useLocale();
  const navigate = useNavigate();
  const { refresh, delivery } = useMissions();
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
  // Two changes can arrive before the screen draws again: `preparing` would still read false.
  const choosing = useRef(false);
  // The phone could not keep the images: the item waits in the queue, and the button waits for it again.
  const [kept, setKept] = useState<string | null>(null);
  const locked = kept !== null;
  const canvas = useRef<HTMLCanvasElement | null>(null);
  // One upload key per image, and the server's photo id once uploaded: the next event does not upload it again.
  const keys = useRef({ photo: "", signature: "" });
  const ids = useRef<{ photo: string | null; signature: string | null }>({
    photo: null,
    signature: null,
  });
  const left = useLeft();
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

  function photoProblem(reason: Exclude<PhotoRefusal, "unavailable"> | "lost"): Problem {
    switch (reason) {
      case "invalidPhoto":
        return { kind: "photo", key: "photoInvalid" };
      case "photoRefused":
      case "lost":
        return { kind: "photo", key: "photoRefused" };
      case "missionEnded":
        return { kind: "photo", key: "photoMissionEnded" };
      default:
        return { kind: "refusal", reason };
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || preparing || over) return;
    const signal = left();
    if (kept !== null) {
      setBusy(true);
      setProblem(null);
      return void answer(
        await delivery.wait(kept, { left: signal, mission: missionEndOf(mission) }),
        photoOnly,
      );
    }
    if (waitingAgent) return;
    // R402: the time of this press, not of the photo (an offer accepted in between must not outdate the proof). On the agent's path the
    // hand-over comes after the validation too.
    const pressedAt = serverClock.press();
    if (!photoOnly && !signed) return setProblem({ kind: "sig" });
    if (photo === null) return setProblem({ kind: "photoMissing" });
    setBusy(true);
    setProblem(null);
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
    // The position is optional off the photo kind: the one reading of the screen, else one short try, read while the proof already waits.
    const here =
      typeof position === "object" && position !== null
        ? Promise.resolve(position)
        : canPhotoOnly
          ? undefined
          : currentPosition(BEST_EFFORT_POSITION_MS);
    const files: { id: string; blob: Blob }[] = [];
    const entry = (blob: Blob, key: string, photoId: string | null) => {
      const file = crypto.randomUUID();
      // Already on the server: nothing to keep.
      if (photoId === null) files.push({ id: file, blob });
      return { key, file, bytes: blob.size, photoId };
    };
    const photos = [
      ...(signature === null
        ? []
        : [entry(signature, keys.current.signature, ids.current.signature)]),
      entry(photo, keys.current.photo, ids.current.photo),
    ];
    const outcome = await delivery.submit(
      {
        kind: "proof",
        missionId: mission.id,
        parcelId,
        trackingCode: mission.trackingCode,
        request: {
          eventId: crypto.randomUUID(),
          occurredAt: pressedAt,
          clientSentAt: pressedAt,
          proof:
            signature === null
              ? { kind: "photo", photoId: keys.current.photo }
              : {
                  kind: "signatureAndPhoto",
                  signaturePhotoId: keys.current.signature,
                  photoId: keys.current.photo,
                },
        },
        photos,
      },
      {
        files,
        ...(here === undefined ? {} : { position: here }),
        left: signal,
        mission: missionEndOf(mission),
      },
    );
    answer(outcome, signature === null);
  }

  /**
   * What the screen does with the sender's answer. Left meanwhile: nothing moves; a cash still to enter is a link on the missions list
   * and on AL15 (`CashDueBanner`), which the driver taps.
   */
  function answer(out: Outcome, alone: boolean) {
    const signal = left();
    setBusy(false);
    switch (out.kind) {
      case "done":
        if (signal.aborted) return;
        // LIV-08: a mission with cash goes through AL12 before AL13.
        if (out.missionStatus === "finished")
          void navigate(`${detail}/${mission.cashMillimes === null ? "termine" : "especes"}`, {
            replace: true,
          });
        else void navigate(detail, { replace: true });
        return;
      case "kept":
        if (!out.durable) {
          setKept(out.id);
          setProblem({ kind: "noRoom" });
          void out.later?.then((next) => answer(next, alone));
          return;
        }
        if (signal.aborted) return;
        void navigate(out.last && mission.cashMillimes !== null ? `${detail}/especes` : detail, {
          replace: true,
        });
        return;
      case "waiting":
      case "gone":
        if (!signal.aborted) void navigate(detail, { replace: true });
        return;
      case "refused":
        break;
      default:
        return;
    }
    setKept(null);
    const serverId = (key: string) => out.photos.find((p) => p.key === key)?.photoId ?? null;
    ids.current = {
      photo: serverId(keys.current.photo),
      signature: serverId(keys.current.signature),
    };
    const fresh = () => {
      ids.current = { photo: null, signature: null };
      keys.current = { photo: crypto.randomUUID(), signature: crypto.randomUUID() };
    };
    if (out.stage === "upload") {
      setProblem(photoProblem(out.reason));
      return;
    }
    if (out.stage === "rejected") {
      // 200 `rejected`: the server stored the proof and used both images, so the next send needs fresh uploads.
      fresh();
      setProblem(
        agentPath && (out.reason === "timeOutOfWindow" || out.reason === "clockUntrusted")
          ? { kind: "agentTime", key: out.reason }
          : {
              kind: "rejected",
              key: problemKey(
                { kind: "rejected", reason: out.reason },
                "proof",
                alone ? "photo" : "signatureAndPhoto",
              ),
            },
      );
      if (out.reason === "missionEnded" || out.reason === "stateChanged") setOver(true);
      return;
    }
    // The server wants an agent: the panel shows, the signature and the photo stay (a refusal used neither).
    if (out.reason === "agentRequired" || (out.reason === "proofKindNotAllowed" && agentPath)) {
      if (out.reason === "agentRequired") setGated(true);
      setAnswered(null);
      // Nothing to say "again" when the driver had never asked: the panel's own sentence is enough.
      setRefused(validation !== null);
      void refresh();
      return;
    }
    if (out.reason === "photoUsed") fresh();
    const reason: MissionRefusal =
      out.reason === "codeInvalid" ||
      out.reason === "positionRequired" ||
      out.reason === "proofKindNotAllowed"
        ? "invalidRequest"
        : out.reason;
    setProblem({ kind: "refusal", reason });
  }

  return (
    <form onSubmit={(event) => void submit(event)} noValidate className={STEP_BODY}>
      <TitleBar
        focusKey="photo"
        back={
          <BackArrow
            to={over ? detail : `${detail}/remise/${parcelId}`}
            label={over ? td("title") : t("backToCode")}
          />
        }
      >
        {agentPath ? t("noCode") : photoOnly ? t("titlePhoto") : t("title")}
      </TitleBar>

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
            // A changed drawing is another image: its own upload, never the earlier one's id.
            onSignedChange={(drawn) => {
              keys.current.signature = "";
              ids.current.signature = null;
              setSigned(drawn);
            }}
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

      <StepFoot>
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
          <BigButton
            type="submit"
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
          </BigButton>
        )}
      </StepFoot>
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
