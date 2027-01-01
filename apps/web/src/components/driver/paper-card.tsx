"use client";

import { useId, useRef } from "react";
import { useTranslations } from "next-intl";
import { ATTACHMENT_TYPES, MAX_DRIVER_APPLICATION_BYTES } from "@fastgo/domain";
import { Button, cn, Icon } from "@fastgo/ui";
import { useFileSize } from "@/components/account/file-size";
import type { DriverDocumentCode } from "@/lib/data/driver";
import type { Paper } from "@/lib/driver/paper-queue";
import { useErrorMessage } from "@/lib/forms/use-error-message";

// HEIC is made into a JPEG before it is checked (lib/driver/shrink-photo.ts).
const ACCEPT = [...ATTACHMENT_TYPES, "image/heic", "image/heif"].join(",");
// Two buttons share the line on a phone: their words wrap, the buttons do not stack. `!`: `cn` only
// joins, so the button's own padding and nowrap would win.
const BUTTON = "h-auto! min-h-11 min-w-0 grow px-2! py-2 text-xs! leading-tight whitespace-normal!";

/**
 * One paper of W08. Two real file inputs kept off screen: the camera (touch devices only) and the
 * picker. `required`: a send was tried, so an empty slot says so. `locked`: a send is running or may
 * have gone through, so what is shown stays what is sent.
 */
export function PaperCard({
  kind,
  paper,
  hasToken,
  required,
  locked,
  onPick,
  onRetry,
}: {
  kind: DriverDocumentCode;
  paper: Paper;
  hasToken: boolean;
  required: boolean;
  locked: boolean;
  onPick: (file: File) => void;
  onRetry: () => void;
}) {
  const t = useTranslations("driver.form");
  const contact = useTranslations("contact.errors");
  const message = useErrorMessage();
  const size = useFileSize();
  const id = useId();
  const camera = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const { state, file, previewUrl } = paper;

  const name = t(`documents.${kind}`);
  const labelId = `${id}-label`;
  const stateId = `${id}-state`;
  const named = (action: string) => t("named", { action, document: name });
  const has = state.status !== "empty";

  const error = ((): string | undefined => {
    switch (state.status) {
      case "empty":
        return required ? message("documentRequired") : undefined;
      case "refused":
        if (state.reason === "infected") return t("errors.infected");
        if (state.reason === "pdfRefused") return message("pdfRefused");
        return message(state.reason === "tooLarge" ? "attachmentTooLarge" : "attachmentBadType");
      case "failed": {
        if (state.reason === "tooManyUploads")
          return t("errors.tooManyUploads", {
            size: MAX_DRIVER_APPLICATION_BYTES / (1024 * 1024),
          });
        if (state.reason !== "wait") return t(`errors.${state.reason}`);
        const seconds = state.retryAfterSeconds;
        return seconds === null
          ? contact("waitSoon")
          : contact("wait", { minutes: Math.max(1, Math.ceil(seconds / 60)) });
      }
      default:
        return undefined;
    }
  })();

  const text =
    error ??
    {
      empty: t("state.toAdd"),
      waiting: hasToken ? t("state.queued") : t("state.waitingCheck"),
      uploading: t("state.uploading"),
      stored: t("state.received"),
      refused: "",
      failed: "",
    }[state.status];

  const pick = (input: HTMLInputElement) => {
    const picked = input.files?.[0];
    if (picked && !locked) onPick(picked);
    // The same file can be picked again.
    input.value = "";
  };
  const open = (input: HTMLInputElement | null) => {
    if (!locked) input?.click();
  };
  const shared = {
    type: "button",
    variant: "ghost",
    className: `${BUTTON} basis-0`,
    "aria-describedby": error ? stateId : undefined,
    "aria-disabled": locked || undefined,
  } as const;

  return (
    <div
      ref={card}
      role="group"
      aria-labelledby={labelId}
      data-document={kind}
      data-state={state.status}
      className={cn(
        "flex flex-col gap-3 rounded-md border bg-surface p-3",
        error ? "border-danger" : "border-line",
      )}
    >
      <div className="flex items-start gap-3">
        {previewUrl ? (
          // A local object URL: there is nothing for next/image to optimise.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={previewUrl} alt="" className="size-14 shrink-0 rounded-sm object-cover" />
        ) : (
          <span className="flex size-14 shrink-0 items-center justify-center rounded-sm bg-fill-subtle text-muted">
            <Icon name={kind === "vehiclePhoto" ? "cam" : "doc"} />
          </span>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p id={labelId} className="text-sm font-medium text-ink">
            {name}
            {/* Not a plain space: the star never goes to a line of its own. */}
            {"\u00a0"}
            <span className="sr-only">{t("requiredLabel")}</span>
            <span aria-hidden="true" className="text-danger">
              *
            </span>
          </p>
          {/* There from the start, so that each new state is read out. */}
          <div aria-live="polite">
            <p
              id={stateId}
              className={cn(
                "flex items-start gap-1.5 text-2xs font-medium",
                error ? "text-danger" : state.status === "stored" ? "text-success" : "text-muted",
              )}
            >
              {state.status === "uploading" ? (
                <span
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 shrink-0 rounded-full border-2 border-line border-t-orange motion-safe:animate-spin"
                />
              ) : (
                <Icon
                  name={
                    error
                      ? "warn"
                      : state.status === "stored"
                        ? "check"
                        : state.status === "waiting"
                          ? "clock"
                          : "ul"
                  }
                  size="sm"
                />
              )}
              <span>{text}</span>
            </p>
          </div>
          {file ? (
            <p className="flex min-w-0 gap-2 text-2xs text-muted">
              <bdi dir="ltr" className="truncate">
                {file.name}
              </bdi>
              <span className="shrink-0">{size(file.size)}</span>
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {/* A desktop has no camera to open: the button is for touch devices. */}
        <span className="hidden pointer-coarse:contents">
          <Button
            {...shared}
            data-camera
            aria-label={named(t(has ? "retake" : "take"))}
            onClick={() => open(camera.current)}
          >
            <Icon name="cam" size="sm" />
            {t(has ? "retake" : "take")}
          </Button>
        </span>
        <Button
          {...shared}
          data-choose
          aria-label={named(t(has ? "change" : "choose"))}
          onClick={() => open(picker.current)}
        >
          <Icon name="ul" size="sm" />
          {t(has ? "change" : "choose")}
        </Button>
        {state.status === "failed" ? (
          <Button
            {...shared}
            className={`${BUTTON} basis-full`}
            aria-label={named(t("retry"))}
            onClick={() => {
              if (locked) return;
              // This button goes away with the failure: the focus stays on its card.
              card.current?.querySelector<HTMLElement>("[data-choose]")?.focus();
              onRetry();
            }}
          >
            <Icon name="ref" size="sm" />
            {t("retry")}
          </Button>
        ) : null}
      </div>
      <input
        ref={camera}
        type="file"
        accept="image/*"
        capture="environment"
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={(event) => pick(event.target)}
      />
      <input
        ref={picker}
        type="file"
        accept={ACCEPT}
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={(event) => pick(event.target)}
      />
    </div>
  );
}
