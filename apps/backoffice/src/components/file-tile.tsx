"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button, Dialog, Icon, cn } from "@fastgo/ui";
import { FileIcon, FileMeta } from "./file-meta";
import { useSession } from "./session";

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

export type FileRefusal = "infected" | "gone" | "forbidden";
export type OpenFileAnswer =
  | { status: "ok"; blob: Blob }
  | { status: "refused"; refusal: FileRefusal }
  | { status: "unauthorized" | "unavailable" };

/**
 * One private file behind the API, read only when the person clicks: an image in a dialog, anything else saved under its name. The blob
 * address is given back when the dialog closes or the tile goes. `onAnswer` hears what the API said.
 */
export function FileTile<A extends OpenFileAnswer>({
  label,
  fileName,
  contentType,
  bytes,
  load,
  onAnswer,
  failureText,
  wide = false,
  button,
}: {
  /** What the tile and the dialog call the file. */
  label: string;
  fileName: string;
  contentType: string;
  /** Shown on the tile, when known. */
  bytes?: number;
  load: () => Promise<A>;
  onAnswer?: (answer: A) => void;
  failureText: (failure: Extract<A, { status: "refused" }>["refusal"] | "unavailable") => string;
  /** A paper: the tile fills its cell and the picture gets a wide dialog. */
  wide?: boolean;
  /** A button in a list row in place of the tile: its text, and the name a screen reader says. */
  button?: { text: string; name: string };
}) {
  const t = useTranslations("backoffice.claims.files");
  const { reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<FileRefusal | "unavailable" | null>(null);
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
    const answer: A = await load();
    if (!live.current) return;
    setBusy(false);
    const said: OpenFileAnswer = answer;
    if (said.status !== "ok" && said.status !== "refused")
      return said.status === "unauthorized" ? reload() : setFailure("unavailable");
    onAnswer?.(answer);
    if (said.status === "refused") return setFailure(said.refusal);
    const url = URL.createObjectURL(said.blob);
    if (contentType.startsWith("image/")) setPreview(url);
    else {
      save(url, fileName);
      setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
    }
  }

  return (
    <div
      className={
        button
          ? "flex min-w-0 flex-col items-end gap-1"
          : cn("flex w-full min-w-0 flex-col gap-1", wide ? "h-full" : "max-w-xs")
      }
    >
      {button ? (
        <Button
          size="sm"
          variant="secondary"
          aria-label={button.name}
          aria-busy={busy}
          onClick={() => void open()}
        >
          {busy ? t("opening") : button.text}
        </Button>
      ) : (
        <button
          type="button"
          onClick={() => void open()}
          aria-busy={busy}
          className={cn(
            "flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md border border-line bg-surface px-3 py-2 text-start hover:border-ink aria-busy:cursor-progress",
            wide ? "min-h-16" : "min-h-11",
          )}
        >
          <FileIcon contentType={contentType} />
          <span className="flex min-w-0 flex-col">
            <bdi
              className={cn("text-sm font-semibold text-ink", !wide && "truncate")}
              title={label}
            >
              {label}
            </bdi>
            <span className="text-xs text-muted">
              {busy ? (
                t("opening")
              ) : (
                <FileMeta name={fileName} contentType={contentType} bytes={bytes} />
              )}
            </span>
          </span>
        </button>
      )}
      {failure ? (
        <p role="alert" className="flex items-start gap-1.5 text-xs text-danger">
          <Icon name="warn" size="sm" className="shrink-0" />
          <span>
            {failureText(failure as Extract<A, { status: "refused" }>["refusal"] | "unavailable")}
          </span>
        </p>
      ) : null}
      <Dialog
        wide={wide}
        open={preview !== null}
        onClose={() => setPreview(null)}
        title={<bdi className="break-all">{label}</bdi>}
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus>
              {t("close")}
            </Button>
            <Button onClick={() => preview && save(preview, fileName)}>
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
            alt={label}
            className="max-h-[60vh] w-full rounded-md border border-line bg-white object-contain"
          />
        ) : null}
      </Dialog>
    </div>
  );
}
