/**
 * LIV-05: the camera scanner of the scan screen (AL07). `barcode-detector` is the standard BarcodeDetector API as a ponyfill, so it
 * works in the iPhone PWA and in the Android WebView, which have no native one (or only a partial one). Its zxing wasm file is bundled
 * with the app (`?url`, a local asset): nothing is fetched from a CDN at run time. The detector, and the 1 MB wasm, are loaded only when
 * the scan screen starts the camera. Nothing here throws: a refusal is a result, and manual entry stays on the screen.
 *
 * Formats: the label symbology is not set in the cahier (open question PRO-06), so the common ones are read.
 */
export const SCAN_FORMATS = ["code_128", "qr_code", "data_matrix", "ean_13"] as const;

/** `noCamera`: no camera API, or no camera. `denied`: the person (or the system) refused the permission. `failed`: anything else. */
export type ScannerStart = { ok: true } | { ok: false; reason: "noCamera" | "denied" | "failed" };

export interface ScannerPort {
  /** Opens the rear camera into `video` and calls `onCode` with the text of each code read (the same code can come many times). */
  start(video: HTMLVideoElement, onCode: (code: string) => void): Promise<ScannerStart>;
  /** Stops the camera tracks and the reading. Safe to call twice, or before `start` ended. */
  stop(): void;
  /** ZC8: whether the open camera has a lamp. Looks once more shortly after when it does not say so yet. */
  hasTorch(): Promise<boolean>;
  /** False when it could not be switched (refusal, no camera, stopped). Never throws. */
  setTorch(on: boolean): Promise<boolean>;
}

/** The part of the standard `BarcodeDetector` that is used. */
export type Detector = { detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]> };

export type ScannerDeps = {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  loadDetector?: () => Promise<Detector>;
  /** Time between two readings of the video. */
  intervalMs?: number;
  /** The pause before the second look at the lamp: some Android WebViews fill the capabilities after the stream starts. */
  wait?: () => Promise<void>;
};

const TORCH_RECHECK_MS = 500;

/** `torch` is not in the DOM types. */
const torchOf = (track: MediaStreamTrack | undefined) =>
  (track?.getCapabilities?.() as { torch?: boolean } | undefined)?.torch === true;

/** The ponyfill and its local wasm, loaded on first use. */
async function loadDefaultDetector(): Promise<Detector> {
  const [{ BarcodeDetector, setZXingModuleOverrides }, wasm] = await Promise.all([
    import("barcode-detector/ponyfill"),
    import("zxing-wasm/reader/zxing_reader.wasm?url"),
  ]);
  setZXingModuleOverrides({
    locateFile: (path, prefix) => (path.endsWith(".wasm") ? wasm.default : prefix + path),
  });
  return new BarcodeDetector({ formats: [...SCAN_FORMATS] });
}

const isDenied = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  ["NotAllowedError", "SecurityError", "PermissionDeniedError"].includes(
    String((error as { name?: unknown }).name),
  );

export function createScanner(deps: ScannerDeps = {}): ScannerPort {
  const intervalMs = deps.intervalMs ?? 250;
  let stream: MediaStream | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let video: HTMLVideoElement | null = null;
  // `stop` called while `start` is still waiting for the permission or the detector: the late camera must be closed.
  let generation = 0;

  const release = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    if (video !== null) video.srcObject = null;
    video = null;
  };

  const videoTrack = () => stream?.getVideoTracks()[0];

  return {
    async hasTorch() {
      const mine = generation;
      try {
        if (stream === null) return false;
        if (torchOf(videoTrack())) return true;
        await (deps.wait?.() ?? new Promise((resolve) => setTimeout(resolve, TORCH_RECHECK_MS)));
        return mine === generation && torchOf(videoTrack());
      } catch {
        return false;
      }
    },
    async setTorch(on) {
      const mine = generation;
      const track = stream === null ? undefined : videoTrack();
      if (track === undefined) return false;
      try {
        await track.applyConstraints({ advanced: [{ torch: on } as MediaTrackConstraintSet] });
        // An `advanced` constraint the camera cannot meet is ignored, not refused: believe what the track says, when it says it.
        const now = (track.getSettings?.() as { torch?: boolean } | undefined)?.torch;
        return mine === generation && (now === undefined || now === on);
      } catch {
        return false;
      }
    },
    async start(target, onCode) {
      release();
      const mine = ++generation;
      const getUserMedia =
        deps.getUserMedia ??
        (typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia
          ? navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
          : undefined);
      if (getUserMedia === undefined) return { ok: false, reason: "noCamera" };
      let opened: MediaStream;
      try {
        opened = await getUserMedia({ video: { facingMode: "environment" } });
      } catch (error) {
        return { ok: false, reason: isDenied(error) ? "denied" : "noCamera" };
      }
      if (mine !== generation) {
        opened.getTracks().forEach((track) => track.stop());
        return { ok: false, reason: "failed" };
      }
      let detector: Detector;
      try {
        detector = await (deps.loadDetector ?? loadDefaultDetector)();
        target.srcObject = opened;
        await target.play().catch(() => {});
      } catch {
        opened.getTracks().forEach((track) => track.stop());
        return { ok: false, reason: "failed" };
      }
      if (mine !== generation) {
        opened.getTracks().forEach((track) => track.stop());
        target.srcObject = null;
        return { ok: false, reason: "failed" };
      }
      stream = opened;
      video = target;
      let busy = false;
      timer = setInterval(() => {
        if (busy || mine !== generation || target.readyState < 2) return;
        busy = true;
        detector
          .detect(target)
          .then((codes) => {
            if (mine !== generation) return;
            for (const code of codes) if (code.rawValue !== "") onCode(code.rawValue);
          })
          .catch(() => {})
          .finally(() => {
            busy = false;
          });
      }, intervalMs);
      return { ok: true };
    },
    stop() {
      generation += 1;
      release();
    },
  };
}
