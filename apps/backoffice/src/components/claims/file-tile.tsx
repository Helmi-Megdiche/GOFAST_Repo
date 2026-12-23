"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button, Dialog, Icon } from "@fastgo/ui";
import { createFileClient, openAttachment, type ClaimFile } from "@/lib/claim-files";
import { useSession } from "../session";
import { FileIcon, FileMeta } from "./file-meta";

function save(url: string, name: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
}

/** The browser reads the blob after the click returns: its address is given back a little later. */
const REVOKE_AFTER_MS = 60_000;

/**
 * One file of a claim, opened through the claim (DR21): an image in a dialog, a PDF saved under its name. `onOpened` hears an opening the
 * scan answered, which is what changes the state of a contact file.
 */
export function FileTile({
  ticketRef,
  file,
  onOpened,
}: {
  ticketRef: string;
  file: ClaimFile;
  onOpened?: () => void;
}) {
  const t = useTranslations("backoffice.claims.files");
  const { reload } = useSession();
  const [client] = useState(() => createFileClient());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<"infected" | "gone" | "unavailable" | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => () => void (preview && URL.revokeObjectURL(preview)), [preview]);

  async function open() {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    const answer = await openAttachment(client, ticketRef, file.id);
    if (!live.current) return;
    setBusy(false);
    if (answer.status === "refused") {
      setFailure(answer.refusal);
      if (answer.refusal === "infected") onOpened?.();
      return;
    }
    if (answer.status !== "ok")
      return answer.status === "unauthorized" ? reload() : setFailure("unavailable");
    const url = URL.createObjectURL(answer.blob);
    if (file.content_type.startsWith("image/")) setPreview(url);
    else {
      save(url, file.name);
      setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
    }
    onOpened?.();
  }

  return (
    <div className="flex w-full max-w-xs min-w-0 flex-col gap-1">
      <button
        type="button"
        onClick={() => void open()}
        aria-busy={busy}
        className="flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md border border-line bg-surface px-3 py-2 text-start hover:border-ink aria-busy:cursor-progress"
      >
        <FileIcon contentType={file.content_type} />
        <span className="flex min-w-0 flex-col">
          <bdi className="truncate text-sm font-semibold text-ink" title={file.name}>
            {file.name}
          </bdi>
          <span className="text-xs text-muted">
            {busy ? (
              t("opening")
            ) : (
              <FileMeta name={file.name} contentType={file.content_type} bytes={file.size_bytes} />
            )}
          </span>
        </span>
      </button>
      {failure ? (
        <p role="alert" className="flex items-start gap-1.5 text-xs text-danger">
          <Icon name="warn" size="sm" className="shrink-0" />
          <span>{t(`openFailure.${failure}`)}</span>
        </p>
      ) : null}
      <Dialog
        open={preview !== null}
        onClose={() => setPreview(null)}
        title={<bdi className="break-all">{file.name}</bdi>}
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus>
              {t("close")}
            </Button>
            <Button onClick={() => preview && save(preview, file.name)}>
              <Icon name="dl" size="sm" />
              {t("download")}
            </Button>
          </>
        }
      >
        {preview ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={preview}
            alt={file.name}
            className="max-h-[60vh] w-full rounded-md border border-line bg-fill-subtle object-contain"
          />
        ) : null}
      </Dialog>
    </div>
  );
}
