"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { createFileClient } from "@/lib/claim-files";
import { openLibraryDocument } from "@/lib/documents";
import type { Purchase } from "@/lib/purchases";
import { FileTile } from "../file-tile";

/** The files of a purchase (GES-10): read through the documents library, and removed there. */
export function PurchaseFiles({ files }: { files: Purchase["documents"] }) {
  const failures = useTranslations("backoffice.documents.failure");
  const locale = useLocale() as Locale;
  const [client] = useState(() => createFileClient());
  return (
    <ul className="flex w-full max-w-52 flex-col gap-1 text-start">
      {files.map((file) => (
        <li key={file.id}>
          <FileTile
            label={file.name}
            fileName={file.name}
            contentType={file.content_type}
            load={() => openLibraryDocument(client, { source: "upload", id: file.id }, locale)}
            failureText={(failure) => failures(failure)}
          />
        </li>
      ))}
    </ul>
  );
}
