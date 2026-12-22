"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button, Ltr } from "@fastgo/ui";
import { qrPath, secretGroups } from "@/lib/invitation";

/** The QR code (drawn here, dark on white with its quiet zone) and the same secret to type. */
export function Authenticator({ uri, secret }: { uri: string; secret: string }) {
  const t = useTranslations("backoffice.invitation");
  const [copied, setCopied] = useState<boolean | null>(null);
  const qr = qrPath(uri);
  async function copy() {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div className="flex flex-col items-center gap-3">
      <p className="text-sm">{t("scan")}</p>
      {/* A scanner needs dark on light in both themes: the colors come from the SVG's own keywords. */}
      <svg
        role="img"
        aria-label={t("qr")}
        viewBox={`0 0 ${qr.size} ${qr.size}`}
        shapeRendering="crispEdges"
        className="size-48 rounded-md border border-line"
      >
        <rect width={qr.size} height={qr.size} fill="white" />
        <path d={qr.path} fill="black" />
      </svg>
      <div className="flex w-full flex-col items-center gap-1">
        <span className="text-xs font-medium text-ink">{t("secret")}</span>
        <Ltr mono className="text-center break-words">
          {secretGroups(secret)}
        </Ltr>
        <Button size="sm" variant="secondary" onClick={() => void copy()}>
          {t("copy")}
        </Button>
        <span role="status" className="text-2xs text-muted">
          {copied === null ? "" : t(copied ? "copied" : "copyFailed")}
        </span>
      </div>
    </div>
  );
}
