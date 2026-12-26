import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button, Field, Icon, Input, Ltr } from "@fastgo/ui";
import { useMissions } from "@/components/missions-provider";
import { useLeft } from "@/components/use-left";
import { afterCash } from "./cash-entry";
import {
  BackLink,
  MissionGate,
  RefusalAlert,
  StepHeading,
  useRouteMission,
} from "@/components/pickup-parts";
import type { Mission, MissionRefusal } from "@/lib/data";
import { createScanner, type ScannerPort, type ScannerStart } from "@/lib/scanner";
import { serverClock } from "@/lib/server-clock";

type Note = "unknown" | "duplicate" | "added" | null;

/** The camera view. It starts when the screen shows and stops (tracks closed) when it leaves. Never blocks: the manual entry is always there. */
function Camera({ onCode }: { onCode: (code: string) => void }) {
  const t = useTranslations("driverApp.scan");
  const videoRef = useRef<HTMLVideoElement>(null);
  const onCodeRef = useRef(onCode);
  const [state, setState] = useState<ScannerStart | "starting">("starting");
  const scannerRef = useRef<ScannerPort | null>(null);
  // ZC8: null, no lamp to show; else whether it is lit. It goes away when it cannot be lit; one that does not go off keeps its button.
  const [lamp, setLamp] = useState<boolean | null>(null);
  const switching = useRef(false);

  useEffect(() => {
    onCodeRef.current = onCode;
  });

  useEffect(() => {
    const video = videoRef.current;
    if (video === null) return;
    const scanner = createScanner();
    scannerRef.current = scanner;
    let alive = true;
    void scanner
      .start(video, (code) => onCodeRef.current(code))
      .then(async (result) => {
        if (!alive) return;
        setState(result);
        if (result.ok && (await scanner.hasTorch()) && alive) setLamp(false);
      });
    return () => {
      alive = false;
      scanner.stop();
      setLamp(null);
    };
  }, []);

  async function toggleLamp() {
    const scanner = scannerRef.current;
    if (scanner === null || lamp === null || switching.current) return;
    switching.current = true;
    const done = await scanner.setTorch(!lamp);
    switching.current = false;
    if (scannerRef.current === scanner) setLamp(done ? !lamp : lamp || null);
  }

  const failure = state !== "starting" && !state.ok ? state.reason : null;
  return (
    <div className="flex flex-col gap-2">
      <div className="relative" hidden={failure !== null}>
        <video
          ref={videoRef}
          muted
          playsInline
          aria-label={t("camera")}
          className="block aspect-[4/3] w-full rounded-xl bg-navy object-cover"
        />
        {lamp === null ? null : (
          <button
            type="button"
            aria-label={t("lamp")}
            aria-pressed={lamp}
            onClick={() => void toggleLamp()}
            className="absolute end-2 top-2 inline-flex size-12 cursor-pointer items-center justify-center rounded-full border border-line bg-surface text-ink aria-pressed:border-orange aria-pressed:bg-orange aria-pressed:text-navy"
          >
            <Icon name="flash" />
          </button>
        )}
      </div>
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

/**
 * AL07 (LIV-05, R502, T21): scan the parcels of an arrived pickup, then "Colis récupéré" (`pickedUp`). LIV-10: the sender keeps the
 * pickup at the press; without an answer it is sent later. `onSending`: the mission may already show as finished, the screen stays.
 */
export function ScanStep({
  mission,
  onSending = () => {},
}: {
  mission: Mission;
  onSending?: (sending: boolean) => void;
}) {
  const t = useTranslations("driverApp.scan");
  const locale = useLocale();
  const navigate = useNavigate();
  const { delivery } = useMissions();
  const left = useLeft();
  const [scanned, setScanned] = useState<string[]>([]);
  const [note, setNote] = useState<Note>(null);
  const [code, setCode] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<MissionRefusal | null>(null);
  // The barcodes are part of the event: nothing is added while its outcome is waited for.
  const sending = useRef(false);
  const known = useMemo(() => new Set(mission.items.map((i) => i.barcode)), [mission.items]);
  const total = mission.items.length;
  const missing = total - scanned.length;

  const scannedRef = useRef<string[]>([]);
  const take = useCallback(
    (raw: string) => {
      const value = raw.trim();
      // The camera callback may still fire once the event is built: a scan then would show a parcel that is not sent.
      if (value === "" || sending.current) return;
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
    if (sending.current) return;
    sending.current = true;
    onSending(true);
    setBusy(true);
    setRefusal(null);
    const signal = left();
    const out = await delivery.submit(
      {
        kind: "pickup",
        missionId: mission.id,
        trackingCode: mission.trackingCode,
        event: {
          eventId: crypto.randomUUID(),
          occurredAt: serverClock.press(),
          barcodes: scannedRef.current,
        },
        cashMillimes: mission.cashMillimes,
      },
      { left: signal },
    );
    if (signal.aborted) return;
    if (out.kind === "done" || out.kind === "kept") {
      // LIV-08: a pickup that collects cash asks how much was received (AL12), then goes back to the list.
      if (out.due) void navigate(`/${locale}/missions/${mission.id}/especes`, { replace: true });
      else if (out.kind === "kept" && mission.cashMillimes === null)
        void navigate(`/${locale}/missions`, { state: { notice: "pickedUpKept" } });
      else {
        const offered = out.kind === "done" ? out.deliveryOffered : undefined;
        const next = afterCash(locale, mission.id, "pickup", offered);
        void navigate(next.to, { state: next.state });
      }
      return;
    }
    if (out.kind !== "refused") {
      // Another tab has it: the mission screen says what waits.
      void navigate(`/${locale}/missions/${mission.id}`, { replace: true });
      return;
    }
    sending.current = false;
    onSending(false);
    setBusy(false);
    setRefusal(out.reason as MissionRefusal);
    setConfirming(false);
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

      {confirming ? (
        <div className="flex flex-col gap-4">
          <Alert tone="warning" className="text-start">
            {t.rich("partialBody", { count: missing, ltr: (chunks) => <Ltr>{chunks}</Ltr> })}
          </Alert>
          {refusal === null ? null : <RefusalAlert reason={refusal} />}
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

          {busy ? null : <Camera onCode={takeCamera} />}

          {busy ? null : (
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

          {busy ? null : noteText === null ? null : (
            <Alert
              tone={note === "unknown" ? "error" : note === "added" ? "success" : "warning"}
              className="text-start"
            >
              {noteText}
            </Alert>
          )}
          {refusal === null ? null : <RefusalAlert reason={refusal} />}

          <Button
            size="lg"
            fullWidth
            disabled={scanned.length === 0 || busy}
            onClick={() => (missing > 0 ? setConfirming(true) : void send())}
          >
            {t("confirm")}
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
      {(m) => <ScanStep mission={m} onSending={setSending} />}
    </MissionGate>
  );
}
