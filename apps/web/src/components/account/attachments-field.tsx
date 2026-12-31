"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { CLAIM_ATTACHMENT_MAX_FILES, CLAIM_ATTACHMENT_TYPES, MAX_PDF_PAGES } from "@fastgo/domain";
import { Button, cn, Icon } from "@fastgo/ui";
import type { AttachmentRow } from "@/lib/account/attachment-queue";
import { useAppFrame } from "./app-frame";
import { ATTACHMENT_MAX_MB } from "./claim-parts";
import { useFileSize } from "./file-size";
import type { Attachments } from "./use-attachments";

export const isBadRow = (row: AttachmentRow) =>
  row.state.status === "refused" || row.state.status === "failed";

export const isPendingRow = (row: AttachmentRow) =>
  row.state.status === "waiting" || row.state.status === "uploading";

/**
 * Up to 5 pictures or PDF files (H12, ESP-06), uploaded as they are picked. The picker is a real file
 * input kept off screen, without `capture`: a phone offers its camera and its gallery itself.
 * `blocked`: a send was refused because of a file; the first such row's button takes the focus.
 * `locked`: a send is running, so what is shown stays what is sent.
 */
export function AttachmentsField({
  attachments,
  blocked,
  locked,
  actions,
}: {
  attachments: Attachments;
  blocked: boolean;
  locked: boolean;
  /** At the end of the picker's row on wide screens: the reply's send button. */
  actions?: ReactNode;
}) {
  const t = useTranslations("claims.new");
  const app = useAppFrame();
  const camera = useRef<HTMLInputElement>(null);
  const [photo, setPhoto] = useState<"preparing" | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const helpId = useId();
  const errorId = useId();
  const { rows, dropped } = attachments;
  const firstBad = blocked ? rows.find(isBadRow)?.localId : undefined;
  const error = dropped
    ? t("errors.attachmentTooMany", { count: CLAIM_ATTACHMENT_MAX_FILES })
    : firstBad
      ? t("errors.filesBlocked")
      : null;

  /** App only: the camera's picture is shrunk before it is queued (the limit is 5 MB). */
  const takePhoto = (file: File | undefined) => {
    if (!app || !file || locked) return;
    setPhoto("preparing");
    attachments.hold(
      app.preparePhoto(file).then((blob) => {
        // Gone meanwhile (left, or signed out): nothing is queued or sent.
        if (!mounted.current) return false;
        setPhoto(null);
        // A picture that cannot be read is queued as it is: the API checks it, and a refused row stops the send.
        const name = `photo-${Date.now()}.jpg`;
        attachments.add([blob ? new File([blob], name, { type: "image/jpeg" }) : file]);
        return true;
      }),
    );
  };

  /** The row's remove button goes with it: the focus moves on first, so a keyboard is not lost. */
  const remove = (localId: string) => {
    const buttons = [...(root.current?.querySelectorAll<HTMLElement>("[data-remove]") ?? [])];
    const index = rows.findIndex((row) => row.localId === localId);
    const next =
      buttons[index + 1] ??
      buttons[index - 1] ??
      root.current?.querySelector<HTMLElement>("[data-add]");
    next?.focus();
    attachments.remove(localId);
  };

  return (
    <div ref={root} className="flex flex-col">
      <input
        ref={input}
        type="file"
        multiple
        accept={CLAIM_ATTACHMENT_TYPES.join(",")}
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={(event) => {
          if (!locked) attachments.add(Array.from(event.target.files ?? []));
          // The same file can be picked again after it was removed.
          event.target.value = "";
        }}
      />
      {app ? (
        <input
          ref={camera}
          type="file"
          accept="image/*"
          capture="environment"
          data-camera=""
          tabIndex={-1}
          aria-hidden="true"
          className="sr-only"
          onChange={(event) => {
            takePhoto(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      ) : null}
      {/* One live region, there before the first file, so that a row's new state is read out. */}
      <div aria-live="polite">
        {rows.length > 0 ? (
          <ul className="mb-3 flex flex-col gap-2">
            {rows.map((row) => (
              <Row
                key={row.localId}
                row={row}
                locked={locked}
                invalid={row.localId === firstBad}
                errorId={error ? errorId : undefined}
                onRetry={() => attachments.retry(row.localId)}
                onRemove={() => remove(row.localId)}
              />
            ))}
          </ul>
        ) : null}
        {error ? (
          <p
            id={errorId}
            className="mb-3 flex items-start gap-1.5 text-2xs font-medium text-danger"
          >
            <Icon name="warn" size="sm" className="shrink-0" />
            <span>{error}</span>
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Button
          data-add
          type="button"
          variant="ghost"
          className="h-auto! min-h-11 w-full py-2 whitespace-normal! sm:w-auto"
          aria-describedby={error ? `${helpId} ${errorId}` : helpId}
          aria-disabled={locked || undefined}
          onClick={() => {
            if (!locked) input.current?.click();
          }}
        >
          <Icon name="ul" className="shrink-0" />
          {t("attach")}
        </Button>
        {app ? (
          <Button
            type="button"
            variant="ghost"
            className="h-auto! min-h-11 w-full py-2 whitespace-normal! sm:w-auto"
            aria-disabled={locked || photo === "preparing" || undefined}
            onClick={() => {
              if (!locked && photo !== "preparing") camera.current?.click();
            }}
          >
            <Icon name="cam" className="shrink-0" />
            {t("takePhoto")}
          </Button>
        ) : null}
        {actions}
      </div>
      {app ? (
        <p role="status" className="text-2xs text-muted">
          {photo === "preparing" ? t("photoPreparing") : ""}
        </p>
      ) : null}
      <p id={helpId} className="mt-2 text-2xs text-muted">
        {t("attachHelp", { size: ATTACHMENT_MAX_MB, count: CLAIM_ATTACHMENT_MAX_FILES })}
      </p>
    </div>
  );
}

function useStateText() {
  const t = useTranslations("claims.new");
  const formErrors = useTranslations("forms.errors");
  return (state: AttachmentRow["state"]): string => {
    switch (state.status) {
      case "waiting":
        return t("waiting");
      case "uploading":
        return t("uploading");
      case "ready":
        return t("ready");
      case "refused":
        return {
          tooLarge: () => t("errors.fileTooLarge", { size: ATTACHMENT_MAX_MB }),
          badType: () => t("errors.fileBadType"),
          pdfRefused: () => formErrors("pdfRefused", { pages: MAX_PDF_PAGES }),
          infected: () => t("errors.fileInfected"),
          accessDenied: () => t("errors.fileDenied"),
        }[state.reason]();
      case "failed":
        return {
          unavailable: () => t("errors.fileUnavailable"),
          wait: () => t("errors.fileWait"),
          expired: () => t("errors.fileExpired"),
          tooManyUnsent: () => t("errors.fileTooManyUnsent"),
        }[state.reason]();
    }
  };
}

function StateIcon({ state }: { state: AttachmentRow["state"] }) {
  if (state.status === "uploading") {
    return (
      <span
        aria-hidden="true"
        className="mt-0.5 size-3.5 shrink-0 rounded-full border-2 border-line border-t-orange motion-safe:animate-spin"
      />
    );
  }
  const name = state.status === "ready" ? "check" : state.status === "waiting" ? "clock" : "warn";
  return <Icon name={name} size="sm" className="shrink-0" />;
}

function Row({
  row,
  locked,
  invalid,
  errorId,
  onRetry,
  onRemove,
}: {
  row: AttachmentRow;
  locked: boolean;
  /** The send was refused and this is the first file to fix. */
  invalid: boolean;
  errorId: string | undefined;
  onRetry: () => void;
  onRemove: () => void;
}) {
  const t = useTranslations("claims.new");
  const size = useFileSize();
  const stateText = useStateText();
  const stateId = useId();
  const bad = isBadRow(row);
  const failed = row.state.status === "failed";
  const removeButton = useRef<HTMLButtonElement>(null);
  const describedBy = bad ? [stateId, errorId].filter(Boolean).join(" ") : undefined;
  const { name } = row.file;

  return (
    <li
      className={cn(
        "flex items-start gap-3 rounded-md border bg-surface p-2",
        bad ? "border-danger" : "border-line",
      )}
    >
      <Thumbnail row={row} />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
        <p className="max-w-full truncate text-sm font-medium text-ink">
          <bdi dir="ltr">{name}</bdi>
        </p>
        <p className="text-2xs text-muted">{size(row.file.size)}</p>
        <p
          id={stateId}
          className={cn(
            "flex items-start gap-1.5 text-2xs font-medium",
            bad ? "text-danger" : row.state.status === "ready" ? "text-success" : "text-muted",
          )}
        >
          <StateIcon state={row.state} />
          <span>{stateText(row.state)}</span>
        </p>
        {failed ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mt-1 h-11"
            aria-label={t("retryName", { name })}
            aria-describedby={describedBy}
            aria-disabled={locked || undefined}
            data-invalid={invalid ? "true" : undefined}
            onClick={() => {
              if (locked) return;
              // This button goes away with the failure: the focus stays on its row.
              removeButton.current?.focus();
              onRetry();
            }}
          >
            <Icon name="ref" size="sm" />
            {t("retry")}
          </Button>
        ) : null}
      </div>
      <button
        ref={removeButton}
        data-remove
        type="button"
        aria-label={t("removeAttachment", { name })}
        aria-describedby={describedBy}
        aria-disabled={locked || undefined}
        data-invalid={invalid && !failed ? "true" : undefined}
        onClick={() => {
          if (!locked) onRemove();
        }}
        className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-muted hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
      >
        <Icon name="x" />
      </button>
    </li>
  );
}

function Thumbnail({ row }: { row: AttachmentRow }) {
  return row.previewUrl ? (
    // A local object URL: there is nothing for next/image to optimise.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={row.previewUrl} alt="" className="size-12 shrink-0 rounded-sm object-cover" />
  ) : (
    <span className="flex size-12 shrink-0 items-center justify-center rounded-sm bg-fill-subtle text-muted">
      <Icon name={row.file.type.startsWith("image/") ? "cam" : "doc"} />
    </span>
  );
}
