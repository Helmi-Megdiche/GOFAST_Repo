"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button, Dialog, Icon } from "@fastgo/ui";
import { AuthRequiredError } from "@/lib/api/errors";
import { leaveForSignInOnce } from "@/lib/api/unauthorized";
import { claimsPort } from "@/lib/data";
import type { AttachmentMeta } from "@/lib/data/claim-model";
import { useSession } from "@/lib/data/use-session";
import { saveBlob } from "@/lib/save-blob";
import { useFileSize } from "./file-size";

type Picture = { name: string; url: string };

/**
 * The files of one message (ESP-06, T30): each is read on demand. A picture opens in a dialog, a PDF
 * is saved under its name. No URL of the API is linked: the bytes come through the port.
 */
export function MessageFiles({ reference, files }: { reference: string; files: AttachmentMeta[] }) {
  const t = useTranslations("claims.detail");
  const size = useFileSize();
  const locale = useLocale();
  const session = useSession();
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<"fileGone" | "openFailed" | null>(null);
  const [picture, setPicture] = useState<Picture | null>(null);
  const [broken, setBroken] = useState(false);
  const actions = useRef<HTMLSpanElement>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!picture) return;
    // After the dialog's own effect has opened it: the safe button takes the focus.
    actions.current?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
    return () => URL.revokeObjectURL(picture.url);
  }, [picture]);

  const open = async (file: AttachmentMeta) => {
    if (opening || !session) return;
    setOpening(file.id);
    setError(null);
    try {
      const result = await claimsPort().openAttachment(session, reference, file.id);
      if (!alive.current) return;
      if (result.status !== "ok") {
        setError(result.status === "notFound" ? "fileGone" : "openFailed");
      } else {
        const blob = new Blob([result.file], { type: file.type });
        if (file.type.startsWith("image/")) {
          setBroken(false);
          setPicture({ name: file.name, url: URL.createObjectURL(blob) });
        } else saveBlob(file.name, blob);
      }
    } catch (cause) {
      if (cause instanceof AuthRequiredError) {
        leaveForSignInOnce(locale, window.location.pathname);
        return;
      }
      setError("openFailed");
    }
    setOpening(null);
  };

  return (
    <div className="mt-1 flex flex-col gap-2">
      <ul aria-label={t("attachments")} className="flex flex-wrap gap-2 text-sm">
        {files.map((file) => (
          <li key={file.id} className="max-w-full">
            <button
              type="button"
              aria-label={t("openFile", { name: file.name, size: size(file.sizeBytes) })}
              aria-busy={opening === file.id || undefined}
              aria-disabled={opening !== null || undefined}
              onClick={() => open(file)}
              className="flex min-h-11 max-w-full items-center gap-2.5 rounded-md border border-line bg-surface px-3 py-2 text-start text-ink hover:border-ink aria-disabled:cursor-progress"
            >
              <Icon
                name={file.type.startsWith("image/") ? "cam" : "doc"}
                className="shrink-0 text-muted"
              />
              <span className="flex min-w-0 flex-col">
                <bdi dir="ltr" className="font-medium break-all">
                  {file.name}
                </bdi>{" "}
                <span className="text-2xs text-muted">
                  {opening === file.id ? t("opening") : size(file.sizeBytes)}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <p role="status" className="sr-only">
        {opening ? t("opening") : ""}
      </p>
      {error ? (
        <p role="alert" className="flex items-start gap-1.5 text-2xs font-medium text-danger">
          <Icon name="warn" size="sm" className="shrink-0" />
          <span>{t(error)}</span>
        </p>
      ) : null}
      {picture ? (
        <Dialog
          open
          wide
          onClose={() => setPicture(null)}
          title={
            <bdi dir="ltr" className="break-all">
              {picture.name}
            </bdi>
          }
          actions={
            <span ref={actions} className="flex flex-wrap justify-end gap-3">
              <Button as="a" href={picture.url} download={picture.name} variant="ghost">
                <Icon name="dl" />
                {t("save")}
              </Button>
              <Button type="submit" autoFocus>
                {t("close")}
              </Button>
            </span>
          }
        >
          {broken ? (
            <p role="alert">{t("openFailed")}</p>
          ) : (
            // A local object URL: there is nothing for next/image to optimise.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={picture.url}
              alt={picture.name}
              onError={() => setBroken(true)}
              className="mx-auto max-h-[70vh] max-w-full rounded-md bg-white object-contain"
            />
          )}
        </Dialog>
      ) : null}
    </div>
  );
}
