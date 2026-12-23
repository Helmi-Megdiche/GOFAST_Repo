import { fileError } from "@fastgo/domain";
import { DRIVER_DOCUMENTS, type DriverDocumentCode } from "../data/driver";
import type { DocumentUploadResult, PaperRefusal } from "../data/ports";

/**
 * The six papers of one driver application (W08, FE-05), with no React and no DOM. One slot per kind.
 * A picked file is checked here, then uploaded at once if there is a token, else it waits for one.
 * Uploads go strictly one at a time, so the newest file of a kind is the last one sent. After a lost
 * answer the server may still be working on the older one: only the API can order those two.
 */
export type PaperState =
  | { status: "empty" }
  | { status: "waiting" }
  | { status: "uploading" }
  | { status: "stored" }
  | { status: "refused"; reason: PaperRefusal }
  | { status: "failed"; reason: "unavailable" | "tooManyUploads" }
  | { status: "failed"; reason: "wait"; retryAfterSeconds: number | null };

/** `file` is null for an empty slot and for a stored one restored after a reload. */
export type Paper = { file: File | null; previewUrl: string | null; state: PaperState };
export type Papers = Readonly<Record<DriverDocumentCode, Paper>>;

type Options = {
  upload: (token: string, kind: DriverDocumentCode, file: File) => Promise<DocumentUploadResult>;
  previewOf: (file: File) => string | null;
  revoke: (url: string) => void;
  /** A large photo is made smaller before it is checked. */
  needsPreparing: (file: File) => boolean;
  prepare: (file: File) => Promise<File>;
  /** An upload said the token is gone; the queue has already taken the files back. */
  onExpired: () => void;
};

const EMPTY: Paper = { file: null, previewUrl: null, state: { status: "empty" } };
const empty = (): Papers =>
  Object.fromEntries(DRIVER_DOCUMENTS.map((kind) => [kind, EMPTY])) as Papers;

const stateOf = (result: Exclude<DocumentUploadResult, { status: "expired" }>): PaperState => {
  switch (result.status) {
    case "stored":
      return { status: "stored" };
    case "refused":
      return { status: "refused", reason: result.reason };
    case "wait":
      return { status: "failed", reason: "wait", retryAfterSeconds: result.retryAfterSeconds };
    default:
      return { status: "failed", reason: result.status };
  }
};

export function createPaperQueue(options: Options) {
  let papers = empty();
  let token: string | null = null;
  let sending = false;
  /** Raised when a slot's content is replaced: an answer for the old content is then ignored. */
  const versions = new Map<DriverDocumentCode, number>();
  const preparing = new Set<DriverDocumentCode>();
  const listeners = new Set<() => void>();
  let waiters: (() => void)[] = [];

  const version = (kind: DriverDocumentCode) => versions.get(kind) ?? 0;
  const bump = (kind: DriverDocumentCode) => {
    versions.set(kind, version(kind) + 1);
    preparing.delete(kind);
  };

  const busy = () =>
    preparing.size > 0 ||
    DRIVER_DOCUMENTS.some((kind) => {
      const { status } = papers[kind].state;
      return status === "uploading" || (status === "waiting" && token !== null);
    });

  const release = () => {
    if (busy()) return;
    const current = waiters;
    waiters = [];
    for (const resolve of current) resolve();
  };

  const publish = (next: Papers) => {
    papers = next;
    for (const listener of listeners) listener();
    release();
  };

  const put = (kind: DriverDocumentCode, paper: Paper) => publish({ ...papers, [kind]: paper });
  const setState = (kind: DriverDocumentCode, state: PaperState) =>
    put(kind, { ...papers[kind], state });

  const revoke = (paper: Paper) => {
    if (paper.previewUrl) options.revoke(paper.previewUrl);
  };

  /** The token is gone, and with it everything the server held. */
  const expire = () => {
    token = null;
    const next = { ...papers };
    for (const kind of DRIVER_DOCUMENTS) {
      const paper = next[kind];
      const { status } = paper.state;
      if (status !== "stored" && status !== "uploading") continue;
      bump(kind);
      next[kind] = paper.file ? { ...paper, state: { status: "waiting" } } : EMPTY;
    }
    publish(next);
  };

  const pump = async (): Promise<void> => {
    if (sending || token === null) return;
    const kind = DRIVER_DOCUMENTS.find(
      (k) => papers[k].state.status === "waiting" && !preparing.has(k),
    );
    const file = kind ? papers[kind].file : null;
    if (!kind || !file) return;
    sending = true;
    const used = token;
    const at = version(kind);
    setState(kind, { status: "uploading" });
    let result: DocumentUploadResult;
    try {
      result = await options.upload(used, kind, file);
    } catch {
      result = { status: "unavailable" };
    }
    sending = false;
    if (result.status === "expired") {
      // A token replaced meanwhile says nothing about the new one.
      if (used === token) {
        expire();
        options.onExpired();
      }
    } else if (at === version(kind)) {
      setState(kind, stateOf(result));
    }
    release();
    void pump();
  };

  /** The file of a slot, once it is as it will be sent: checked, then queued. */
  const accept = (kind: DriverDocumentCode, file: File) => {
    const problem = fileError({ name: file.name, sizeBytes: file.size, type: file.type });
    put(kind, {
      file,
      previewUrl: problem === "badType" ? null : options.previewOf(file),
      state: problem ? { status: "refused", reason: problem } : { status: "waiting" },
    });
    void pump();
  };

  return {
    papers: () => papers,

    configure(next: Pick<Options, "upload" | "onExpired">) {
      options = { ...options, ...next };
    },

    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    pick(kind: DriverDocumentCode, file: File) {
      bump(kind);
      revoke(papers[kind]);
      if (!options.needsPreparing(file)) return accept(kind, file);
      preparing.add(kind);
      put(kind, { file, previewUrl: null, state: { status: "waiting" } });
      const at = version(kind);
      const done = (prepared: File) => {
        if (at !== version(kind)) return release();
        preparing.delete(kind);
        accept(kind, prepared);
      };
      void options.prepare(file).then(done, () => done(file));
    },

    retry(kind: DriverDocumentCode) {
      if (papers[kind].state.status !== "failed") return;
      setState(kind, { status: "waiting" });
      void pump();
    },

    /** The connection is back. */
    retryUnavailable() {
      for (const kind of DRIVER_DOCUMENTS) {
        const { state } = papers[kind];
        if (state.status === "failed" && state.reason === "unavailable") {
          setState(kind, { status: "waiting" });
        }
      }
      void pump();
    },

    setToken(next: string | null) {
      token = next;
      release();
      void pump();
    },

    expire,

    /** The send said the server does not hold these: sent again, or asked again with no file left. */
    missing(kinds: readonly DriverDocumentCode[]) {
      const next = { ...papers };
      for (const kind of kinds) {
        const paper = next[kind];
        bump(kind);
        next[kind] = paper.file ? { ...paper, state: { status: "waiting" } } : EMPTY;
      }
      publish(next);
      void pump();
    },

    /** Papers the server already holds, from the draft of a reloaded page. */
    restore(kinds: readonly DriverDocumentCode[]) {
      const next = { ...papers };
      for (const kind of kinds) {
        if (next[kind].state.status === "empty") {
          next[kind] = { ...EMPTY, state: { status: "stored" } };
        }
      }
      publish(next);
    },

    /** Resolves once no file is being prepared or uploaded, and none waits for a turn. */
    settle(): Promise<void> {
      if (!busy()) return Promise.resolve();
      return new Promise((resolve) => waiters.push(resolve));
    },

    clear() {
      for (const kind of DRIVER_DOCUMENTS) {
        bump(kind);
        revoke(papers[kind]);
      }
      token = null;
      publish(empty());
    },
  };
}
