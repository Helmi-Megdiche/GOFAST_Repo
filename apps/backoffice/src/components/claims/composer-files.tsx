"use client";

import { useRef, useState, type RefObject } from "react";
import { useTranslations } from "next-intl";
import {
  ATTACHMENT_TYPES,
  CLAIM_ATTACHMENT_MAX_BYTES,
  CLAIM_ATTACHMENT_MAX_FILES,
  fileError,
  MAX_PDF_PAGES,
} from "@fastgo/domain";
import { Alert, Button, Icon } from "@fastgo/ui";
import {
  canRetryUpload,
  createFileClient,
  keepsUploadKey,
  uploadAttachment,
  type FileProblem,
} from "@/lib/claim-files";
import { useSession } from "../session";
import { FileIcon, FileMeta } from "../file-meta";

export type ComposerFile = {
  key: string;
  file: File;
  /** The Idempotency-Key of its upload. */
  attempt: string;
  /** The stored upload, once it passed the scan. */
  id: string | null;
  problem: FileProblem | null;
};

const MAX_MB = String(CLAIM_ATTACHMENT_MAX_BYTES / (1024 * 1024));

/** The files picked for the next message. They are uploaded one after the other, as soon as they are picked. */
export function useComposerFiles() {
  const { reload } = useSession();
  const [client] = useState(() => createFileClient());
  const [files, setFiles] = useState<ComposerFile[]>([]);
  const [overflow, setOverflow] = useState(false);
  const queue = useRef(Promise.resolve());
  const removed = useRef(new Set<string>());

  const patch = (key: string, change: Partial<ComposerFile>) =>
    setFiles((list) => list.map((f) => (f.key === key ? { ...f, ...change } : f)));

  function upload({ key, file, attempt }: ComposerFile) {
    queue.current = queue.current.then(async () => {
      if (removed.current.has(key)) return;
      const answer = await uploadAttachment(client, file, attempt);
      if (answer.status === "ok") patch(key, { id: answer.item.id });
      else if (answer.status === "unauthorized") reload();
      else patch(key, { problem: answer.status === "refused" ? answer.refusal : "unavailable" });
    });
  }

  function add(picked: File[]) {
    const room = CLAIM_ATTACHMENT_MAX_FILES - files.length;
    setOverflow(picked.length > room);
    const added = picked.slice(0, room).map((file): ComposerFile => ({
      key: crypto.randomUUID(),
      file,
      attempt: crypto.randomUUID(),
      id: null,
      // A file the rule refuses is never sent.
      problem: fileError({ name: file.name, sizeBytes: file.size, type: file.type }),
    }));
    setFiles((list) => [...list, ...added]);
    added.filter((f) => !f.problem).forEach(upload);
  }

  function retry(row: ComposerFile) {
    const again = {
      ...row,
      problem: null,
      attempt: row.problem && keepsUploadKey(row.problem) ? row.attempt : crypto.randomUUID(),
    };
    patch(row.key, again);
    upload(again);
  }

  function remove(key: string) {
    removed.current.add(key);
    setFiles((list) => list.filter((f) => f.key !== key));
    setOverflow(false);
  }

  return {
    files,
    overflow,
    add,
    retry,
    remove,
    clear: () => {
      setFiles([]);
      setOverflow(false);
    },
    /** The server no longer holds the uploads (`attachmentNotFound`): each one is to be sent again. */
    expire: () =>
      setFiles((list) => list.map((f) => (f.id ? { ...f, id: null, problem: "expired" } : f))),
    uploading: files.some((f) => !f.id && !f.problem),
    failed: files.some((f) => f.problem !== null),
    ids: files.flatMap((f) => (f.id ? [f.id] : [])),
  };
}
export type ComposerFiles = ReturnType<typeof useComposerFiles>;

/** The "Joindre" button and its hint. The picker is a real file input kept off screen: the button is the control. */
export function AttachButton({
  boxRef,
  onOpen,
  onPick,
  disabled,
  hintId,
}: {
  boxRef: RefObject<HTMLDivElement | null>;
  /** The file window opens: the claim can change behind it. */
  onOpen: () => void;
  onPick: (files: File[]) => void;
  disabled: boolean;
  hintId: string;
}) {
  const t = useTranslations("backoffice.claims.files");
  const input = useRef<HTMLInputElement>(null);
  return (
    <div ref={boxRef}>
      <input
        ref={input}
        type="file"
        multiple
        accept={ATTACHMENT_TYPES.join(",")}
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          // The same file can be picked again after it is removed.
          e.target.value = "";
          if (picked.length) onPick(picked);
        }}
      />
      <Button
        variant="ghost"
        disabled={disabled}
        aria-describedby={hintId}
        onClick={() => {
          onOpen();
          input.current?.click();
        }}
      >
        <Icon name="ul" size="sm" />
        {t("attach")}
      </Button>
    </div>
  );
}

export function AttachHint({ id }: { id: string }) {
  const t = useTranslations("backoffice.claims.files");
  return (
    <p id={id} className="text-xs text-muted">
      {t("hint", { size: MAX_MB, count: String(CLAIM_ATTACHMENT_MAX_FILES) })}
    </p>
  );
}

/**
 * One row per picked file. `readOnly` (the claim closed meanwhile) shows them without controls. `onControlGone`: the control
 * clicked goes away, the focus has to go somewhere.
 */
export function ComposerFileList({
  state,
  toClient,
  readOnly,
  disabled,
  onControlGone,
}: {
  state: ComposerFiles;
  /** They go with an answer, not a note: said above the list (T30). */
  toClient: boolean;
  readOnly: boolean;
  disabled: boolean;
  onControlGone: () => void;
}) {
  const t = useTranslations("backoffice.claims.files");
  const formErrors = useTranslations("forms.errors");
  return (
    <>
      {state.files.length && toClient ? (
        <p className="text-sm text-muted">{t("clientReceives")}</p>
      ) : null}
      {state.files.length ? (
        <ul aria-label={t("pickedLabel")} className="flex flex-col gap-2">
          {state.files.map((row) => {
            const { key, file, id, problem } = row;
            const name = file.name;
            const status = id ? "ready" : problem ? "failed" : "uploading";
            return (
              <li
                key={key}
                data-file={status}
                className={`flex items-center gap-3 rounded-md border py-2 ps-3 pe-2 ${problem ? "border-danger bg-danger-light" : "border-line bg-fill-subtle"}`}
              >
                <FileIcon contentType={file.type} />
                <div className="flex min-w-0 flex-1 flex-col">
                  <bdi
                    className="max-w-full self-start truncate text-sm font-semibold text-ink"
                    title={name}
                  >
                    {name}
                  </bdi>
                  <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
                    <FileMeta name={name} contentType={file.type} bytes={file.size} />
                    <span
                      role="status"
                      className={id ? "inline-flex items-center gap-1 text-success" : ""}
                    >
                      {id ? <Icon name="check" size="sm" /> : null}
                      {id ? t("ready") : problem ? null : t("uploading")}
                    </span>
                  </p>
                  {problem ? (
                    <p role="alert" className="text-xs font-medium text-danger">
                      {problem === "pdfRefused"
                        ? formErrors("pdfRefused", { pages: MAX_PDF_PAGES })
                        : t(`problem.${problem}`, { size: MAX_MB })}
                    </p>
                  ) : null}
                </div>
                {!readOnly && problem && canRetryUpload(problem) ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    aria-label={t("retryName", { name })}
                    onClick={() => {
                      state.retry(row);
                      onControlGone();
                    }}
                  >
                    {t("retry")}
                  </Button>
                ) : null}
                {readOnly ? null : (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={t("remove", { name })}
                    onClick={() => {
                      state.remove(key);
                      onControlGone();
                    }}
                    className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted hover:text-ink disabled:cursor-not-allowed"
                  >
                    <Icon name="x" size="sm" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {state.overflow ? (
        <Alert tone="error">{t("tooMany", { count: String(CLAIM_ATTACHMENT_MAX_FILES) })}</Alert>
      ) : null}
    </>
  );
}
