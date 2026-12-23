import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button, Field, Icon, Input, Ltr } from "@fastgo/ui";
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
import { createScanner, type ScannerStart } from "@/lib/scanner";

type Note = "unknown" | "duplicate" | "added" | null;
type Pending = { eventId: string; occurredAt: string; barcodes: string[] };

/** The camera view. It starts when the screen shows and stops (tracks closed) when it leaves. Never blocks: the manual entry is always there. */
function Camera({ onCode }: { onCode: (code: string) => void }) {
  const t = useTranslations("driverApp.scan");
  const videoRef = useRef<HTMLVideoElement>(null);
  const onCodeRef = useRef(onCode);
  const [state, setState] = useState<ScannerStart | "starting">("starting");

  useEffect(() => {
    onCodeRef.current = onCode;
  });

  useEffect(() => {
    const video = videoRef.current;
    if (video === null) return;
    const scanner = createScanner();
    let alive = true;
    void scanner
      .start(video, (code) => onCodeRef.current(code))
      .then((result) => {
        if (alive) setState(result);
      });
    return () => {
      alive = false;
      scanner.stop();
    };
  }, []);

  const failure = state !== "starting" && !state.ok ? state.reason : null;
  return (
    <div className="flex flex-col gap-2">
      <video
        ref={videoRef}
        muted
        playsInline
        aria-label={t("camera")}
        hidden={failure !== null}
        className="aspect-[4/3] w-full rounded-xl bg-navy object-cover"
      />
      {state === "starting" ? (
        <p role="status" className="text-sm text-muted">
          {t("cameraStarting")}
        </p>
      ) : null}
      {failure === null ? null : (
        <Alert tone="warning" className="text-start">
          {failure === "denied"
            ? t("denied")
            : failure === "noCamera"
              ? t("noCamera")
              : t("cameraFailed")}
        </Alert>
      )}
    </div>
  );
}

/** AL07 (LIV-05, R502, T21): scan the parcels of an arrived pickup, then "Colis récupéré" (`pickedUp`). */
export function ScanStep({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.scan");
  const tp = useTranslations("driverApp.pickup");
  const locale = useLocale();
  const navigate = useNavigate();
  const { refresh, noteServerTime, delivery } = useMissions();
  const [scanned, setScanned] = useState<string[]>([]);
  const [note, setNote] = useState<Note>(null);
  const [code, setCode] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<MissionRefusal | null>(null);
  const [held, setHeld] = useState(false);
  // Set at the first send: the barcodes are part of the event, so a retry sends exactly this list and the screen is locked until a final answer.
  const pending = useRef<Pending | null>(null);
  const [locked, setLocked] = useState(false);
  const known = useMemo(() => new Set(mission.items.map((i) => i.barcode)), [mission.items]);
  const total = mission.items.length;
  const missing = total - scanned.length;

  const scannedRef = useRef<string[]>([]);
  const take = useCallback(
    (raw: string) => {
      const value = raw.trim();
      // Locked once the event is built: the camera callback may still fire, and a scan now would show a parcel that is not sent.
      if (value === "" || pending.current !== null) return;
      if (!known.has(value)) setNote("unknown");
      else if (scannedRef.current.includes(value)) setNote("duplicate");
      else {
        scannedRef.current = [...scannedRef.current, value];
        setScanned(scannedRef.current);
        setNote("added");
      }
    },
    [known],
  );

  // The camera reports the same code every tick while it stays in view: a repeat of the last code read is not a second scan.
  const lastCamera = useRef<string | null>(null);
  const takeCamera = useCallback(
    (raw: string) => {
      const value = raw.trim();
      if (value === lastCamera.current) return;
      lastCamera.current = value;
      take(value);
    },
    [take],
  );

  function submitManual(event: FormEvent) {
    event.preventDefault();
    take(code);
    setCode("");
  }

  async function send() {
    pending.current ??= {
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
      barcodes: scannedRef.current,
    };
    setBusy(true);
    setRefusal(null);
    setHeld(false);
    try {
      setLocked(true);
      // LIV-10: nothing live overtakes a waiting proof. The event is kept for the next press.
      if (!(await delivery.mayAct())) {
        setHeld(true);
        setConfirming(false);
        return;
      }
      const result = await missionPort().pickedUp(mission.id, pending.current);
      noteServerTime(result.serverNow);
      if (result.ok) {
        const sentAt = pending.current?.occurredAt ?? new Date().toISOString();
        pending.current = null;
        if (mission.cashMillimes !== null) {
          // LIV-08: a pickup that collects cash asks how much was received (AL12), then goes back to the list.
          delivery.finish(mission.id, {
            trackingCode: mission.trackingCode,
            at: sentAt,
            cashMillimes: mission.cashMillimes,
            kind: "pickup",
          });
          void navigate(`/${locale}/missions/${mission.id}/especes`, { replace: true });
        } else void navigate(`/${locale}/missions`, { state: { notice: "pickedUp" } });
        void refresh();
        return;
      }
      if (result.reason !== "unavailable") {
        pending.current = null;
        setLocked(false);
      }
      setRefusal(result.reason);
      setConfirming(false);
    } catch {
      setRefusal("unavailable");
    } finally {
      setBusy(false);
    }
  }

  const noteText =
    note === "unknown"
      ? t("unknown")
      : note === "duplicate"
        ? t("duplicate")
        : note === "added"
          ? t("added")
          : null;

  return (
    <div className="flex flex-col gap-5 px-4 py-4">
      <BackLink to={`/${locale}/missions/${mission.id}`}>{t("title")}</BackLink>
      <StepHeading focusKey={confirming ? "confirm" : "scan"}>
        {confirming ? t("partialTitle") : t("heading")}
      </StepHeading>

      {confirming && !locked ? (
        <div className="flex flex-col gap-4">
          <Alert tone="warning" className="text-start">
            {t.rich("partialBody", { count: missing, ltr: (chunks) => <Ltr>{chunks}</Ltr> })}
          </Alert>
          {refusal === null ? null : <RefusalAlert reason={refusal} />}
          {held ? <ProofFirstAlert /> : null}
          <Button size="lg" fullWidth disabled={busy} onClick={() => void send()}>
            {t("partialConfirm")}
          </Button>
          <Button
            size="lg"
            fullWidth
            variant="secondary"
            disabled={busy}
            onClick={() => setConfirming(false)}
          >
            {t("partialBack")}
          </Button>
        </div>
      ) : (
        <>
          <p role="status" className="font-semibold">
            {t.rich("progress", {
              scanned: scanned.length,
              total,
              ltr: (chunks) => <Ltr>{chunks}</Ltr>,
            })}
          </p>
          {total === 0 ? <Alert tone="warning">{t("noItems")}</Alert> : null}
          <ul aria-label={t("listLabel")} className="flex flex-col gap-2">
            {mission.items.map((item) => {
              const done = scanned.includes(item.barcode);
              return (
                <li
                  key={item.parcelId}
                  className="flex items-center justify-between gap-3 rounded-lg border border-line bg-surface px-4 py-3"
                >
                  <Ltr mono>{item.barcode}</Ltr>
                  <span className="inline-flex items-center gap-1 text-sm font-semibold">
                    <Icon name={done ? "ok" : "clock"} size="sm" />
                    {done ? t("done") : t("todo")}
                  </span>
                </li>
              );
            })}
          </ul>

          {locked ? (
            <Alert tone="warning" className="text-start">
              {tp("pendingLocked")}
            </Alert>
          ) : (
            <Camera onCode={takeCamera} />
          )}

          {locked ? null : (
            <form
              onSubmit={submitManual}
              className="flex flex-col gap-2"
              aria-label={t("manualTitle")}
            >
              <h2 className="text-sm font-semibold text-muted">{t("manualTitle")}</h2>
              <div className="flex items-end gap-2">
                <Field label={t("manualLabel")} className="flex-1">
                  <Input
                    dir="ltr"
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                  />
                </Field>
                <Button type="submit" variant="secondary">
                  {t("add")}
                </Button>
              </div>
            </form>
          )}

          {locked ? null : noteText === null ? null : (
            <Alert
              tone={note === "unknown" ? "error" : note === "added" ? "success" : "warning"}
              className="text-start"
            >
              {noteText}
            </Alert>
          )}
          {refusal === null ? null : <RefusalAlert reason={refusal} />}
          {held ? <ProofFirstAlert /> : null}

          <Button
            size="lg"
            fullWidth
            disabled={scanned.length === 0 || busy}
            onClick={() => (missing > 0 && !locked ? setConfirming(true) : void send())}
          >
            {locked ? tp("retry") : t("confirm")}
          </Button>
        </>
      )}
    </div>
  );
}

/** `missions/:id/scan`. A mission that is not an arrived pickup has nothing to scan: the detail screen decides what comes next. */
export function ScanScreen() {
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
      {(m) => <ScanStep mission={m} />}
    </MissionGate>
  );
}
