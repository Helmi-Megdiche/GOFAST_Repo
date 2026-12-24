"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, Icon, type ButtonProps } from "@fastgo/ui";
import { apiTransport } from "@/lib/api/client";
import { fetchApiFile, FileError } from "@/lib/api/file";
import { sessionMark } from "@/lib/data/session";
import { useSession } from "@/lib/data/use-session";
import { saveBlob } from "@/lib/save-blob";

/** True in the Android app for a file of the API: a link or an `<img>` on it has no session there. */
export function inAppFile(path: string): boolean {
  return Boolean(apiTransport()?.openFile) && path.startsWith("/v1/");
}

type ApiFileButtonProps = Pick<ButtonProps, "variant" | "size" | "fullWidth" | "className"> & {
  "aria-label"?: string;
  href: string;
  fileName: string;
  /** Replaces the default error line. Null: no answer, or no status. */
  onError?: (status: number | null) => void;
  children: ReactNode;
};

/** A download on the website; in the Android app, a button that fetches the file and opens it. */
export function ApiFileButton({ href, fileName, onError, ...rest }: ApiFileButtonProps) {
  if (!inAppFile(href)) return <Button {...rest} as="a" href={href} download />;
  return <AppFileButton href={href} fileName={fileName} onError={onError} {...rest} />;
}

function AppFileButton({
  href,
  fileName,
  onError,
  children,
  className,
  ...rest
}: ApiFileButtonProps) {
  const t = useTranslations("claims.detail");
  const c = useTranslations("common");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"openFailed" | "noViewer" | null>(null);
  const running = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const open = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    const mark = sessionMark();
    // A late answer opens nothing and shows nothing.
    const gone = () => !alive.current || sessionMark() !== mark;
    try {
      const blob = await fetchApiFile(href);
      if (!gone()) await saveBlob(fileName, blob);
    } catch (cause) {
      if (!gone()) {
        if (onError) onError(cause instanceof FileError ? cause.status : null);
        else
          setError((cause as { code?: unknown }).code === "NO_VIEWER" ? "noViewer" : "openFailed");
      }
    }
    running.current = false;
    if (alive.current) setBusy(false);
  };

  return (
    <span className="flex min-w-0 flex-col items-start gap-1.5">
      <Button
        {...rest}
        className={`min-h-12 ${className ?? ""}`}
        aria-disabled={busy || undefined}
        aria-busy={busy || undefined}
        onClick={open}
      >
        {busy ? t("opening") : children}
      </Button>
      {error ? (
        <span role="alert" className="flex items-start gap-1.5 text-2xs font-medium text-danger">
          <Icon name="warn" size="sm" className="shrink-0" />
          <span>{error === "noViewer" ? c("noViewer") : t("openFailed")}</span>
        </span>
      ) : null}
    </span>
  );
}

/** An `<img>` of a private picture: the website's cookie fetches it, the Android app must do it itself. */
export function ApiImage({
  src,
  alt,
  className,
  onError,
}: {
  src: string;
  alt: string;
  className?: string;
  onError?: () => void;
}) {
  // eslint-disable-next-line @next/next/no-img-element -- next/image would fetch without the session cookie.
  if (!inAppFile(src)) return <img src={src} alt={alt} className={className} onError={onError} />;
  return <AppImage src={src} alt={alt} className={className} onError={onError} />;
}

function AppImage({ src, alt, className, onError }: Parameters<typeof ApiImage>[0]) {
  const account = useSession()?.accountId;
  const [shown, setShown] = useState<{ of: string; url: string } | null>(null);
  const of = `${account} ${src}`;
  const failed = useRef(onError);
  useEffect(() => {
    failed.current = onError;
  });

  useEffect(() => {
    const abort = new AbortController();
    const mark = sessionMark();
    let url: string | null = null;
    const gone = () => abort.signal.aborted || sessionMark() !== mark;
    fetchApiFile(src, { signal: abort.signal }).then(
      (blob) => {
        if (gone()) return;
        url = URL.createObjectURL(blob);
        setShown({ of: `${account} ${src}`, url });
      },
      () => {
        if (!gone()) failed.current?.();
      },
    );
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [src, account]);

  if (shown?.of !== of) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- a local object URL.
    <img src={shown.url} alt={alt} className={className} onError={onError} />
  );
}
