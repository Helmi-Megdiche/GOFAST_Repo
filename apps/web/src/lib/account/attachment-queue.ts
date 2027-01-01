import { CLAIM_ATTACHMENT_MAX_FILES, fileError } from "@fastgo/domain";
import type { AttachmentMeta } from "../data/claim-model";
import type { UploadResult } from "../data/claims";

/**
 * The files of one claim message (ESP-06), with no React and no DOM. A picked file is checked here,
 * then uploaded at once, strictly one at a time (a phone's uplink; the API reads a body for 60 s at
 * most). The send waits with `settle`.
 */
export type RefusedReason = "tooLarge" | "badType" | "pdfRefused" | "infected" | "accessDenied";
export type FailedReason = "unavailable" | "wait" | "expired" | "tooManyUnsent";

export type AttachmentState =
  | { status: "waiting" }
  | { status: "uploading" }
  | { status: "ready"; attachment: AttachmentMeta }
  | { status: "refused"; reason: RefusedReason }
  | { status: "failed"; reason: FailedReason };

export type AttachmentRow = {
  localId: string;
  file: File;
  previewUrl: string | null;
  state: AttachmentState;
};

type Options = {
  upload: (file: File, key: string) => Promise<UploadResult>;
  mintKey: () => string;
  previewOf: (file: File) => string | null;
  revoke: (url: string) => void;
  /** A thrown upload (401): the caller decides what to do; the row can be sent again. */
  onError: (error: unknown) => void;
};

const stateOf = (result: UploadResult): AttachmentState => {
  if (result.status === "uploaded") return { status: "ready", attachment: result.attachment };
  if (result.status === "wait") return { status: "failed", reason: "wait" };
  if (result.status === "unavailable") return { status: "failed", reason: "unavailable" };
  // Too many unsent uploads ends by itself (24 h): the same file can be tried again.
  return result.reason === "tooManyUnsent"
    ? { status: "failed", reason: "tooManyUnsent" }
    : { status: "refused", reason: result.reason };
};

const pending = (row: AttachmentRow) =>
  row.state.status === "waiting" || row.state.status === "uploading";

export function createAttachmentQueue(options: Options) {
  let rows: readonly AttachmentRow[] = [];
  /** One Idempotency-Key per row, kept on retry (RV-39). */
  const keys = new Map<string, string>();
  const listeners = new Set<() => void>();
  let waiters: ((value: AttachmentMeta[] | null) => void)[] = [];
  let sending = false;
  let count = 0;

  const attachments = (): AttachmentMeta[] | null => {
    const ready = rows.flatMap((row) =>
      row.state.status === "ready" ? [row.state.attachment] : [],
    );
    return ready.length === rows.length ? ready : null;
  };

  const release = (value: AttachmentMeta[] | null) => {
    const current = waiters;
    waiters = [];
    for (const resolve of current) resolve(value);
  };

  const publish = (next: readonly AttachmentRow[]) => {
    rows = next;
    for (const listener of listeners) listener();
    if (!rows.some(pending)) release(attachments());
  };

  const set = (localId: string, state: AttachmentState) => {
    // A removed row is not there any more: its answer is ignored.
    if (!rows.some((row) => row.localId === localId)) return;
    publish(rows.map((row) => (row.localId === localId ? { ...row, state } : row)));
  };

  const pump = async (): Promise<void> => {
    if (sending) return;
    const row = rows.find((r) => r.state.status === "waiting");
    if (!row) return;
    sending = true;
    set(row.localId, { status: "uploading" });
    let key = keys.get(row.localId);
    if (!key) keys.set(row.localId, (key = options.mintKey()));
    let state: AttachmentState;
    try {
      state = stateOf(await options.upload(row.file, key));
    } catch (error) {
      state = { status: "failed", reason: "unavailable" };
      options.onError(error);
    }
    sending = false;
    set(row.localId, state);
    void pump();
  };

  return {
    rows: () => rows,

    /** A form sends with the session and language of now: it says so after each render. */
    configure(next: Pick<Options, "upload" | "onError">) {
      options = { ...options, ...next };
    },

    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** The files over the limit of a message are neither added nor sent. */
    add(files: readonly File[]): { dropped: number } {
      const room = Math.max(0, CLAIM_ATTACHMENT_MAX_FILES - rows.length);
      const added = files.slice(0, room).map((file): AttachmentRow => {
        const problem = fileError({ name: file.name, sizeBytes: file.size, type: file.type });
        return {
          localId: `file-${++count}`,
          file,
          previewUrl: options.previewOf(file),
          state: problem ? { status: "refused", reason: problem } : { status: "waiting" },
        };
      });
      publish([...rows, ...added]);
      void pump();
      return { dropped: files.length - added.length };
    },

    remove(localId: string) {
      const row = rows.find((r) => r.localId === localId);
      if (!row) return;
      if (row.previewUrl) options.revoke(row.previewUrl);
      keys.delete(localId);
      publish(rows.filter((r) => r.localId !== localId));
    },

    retry(localId: string) {
      const row = rows.find((r) => r.localId === localId);
      if (row?.state.status !== "failed") return;
      // An expired upload is gone: the same key would replay its dead id.
      if (row.state.reason === "expired") keys.delete(localId);
      set(localId, { status: "waiting" });
      void pump();
    },

    /** The send said the uploads are too old or already sent: every one of them goes again. */
    expire() {
      publish(
        rows.map((row) =>
          row.state.status === "ready"
            ? { ...row, state: { status: "failed", reason: "expired" } }
            : row,
        ),
      );
    },

    /** Resolves once no file waits or uploads: the attachments, or null if one was not accepted. */
    settle(): Promise<AttachmentMeta[] | null> {
      if (!rows.some(pending)) return Promise.resolve(attachments());
      return new Promise((resolve) => waiters.push(resolve));
    },

    clear() {
      for (const row of rows) if (row.previewUrl) options.revoke(row.previewUrl);
      keys.clear();
      // A waiting send gets null: nothing of an emptied queue is posted.
      release(null);
      publish([]);
    },
  };
}
