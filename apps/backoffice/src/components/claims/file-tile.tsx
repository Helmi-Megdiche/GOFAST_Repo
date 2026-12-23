"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { createFileClient, openAttachment, type ClaimFile } from "@/lib/claim-files";
import { FileTile as PrivateFileTile } from "../file-tile";

/**
 * One file of a claim, opened through the claim (DR21). `onOpened` hears an opening the scan answered, which is what changes the state of a
 * contact file.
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
  const [client] = useState(() => createFileClient());
  return (
    <PrivateFileTile
      label={file.name}
      fileName={file.name}
      contentType={file.content_type}
      bytes={file.size_bytes}
      load={() => openAttachment(client, ticketRef, file.id)}
      onAnswer={(answer) => {
        if (
          answer.status === "ok" ||
          (answer.status === "refused" && answer.refusal === "infected")
        )
          onOpened?.();
      }}
      failureText={(failure) => t(`openFailure.${failure}`)}
    />
  );
}
