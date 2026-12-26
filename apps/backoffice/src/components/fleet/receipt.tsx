"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { CLAIM_ATTACHMENT_MAX_BYTES, fileError } from "@fastgo/domain";
import { createFileClient } from "@/lib/claim-files";
import {
  createDocument,
  createDocumentKeys,
  keepsDocumentKey,
  type DocumentRefusal,
} from "@/lib/documents";
import type { DocumentUploadKind } from "@fastgo/domain";
import { useSession } from "../session";
import { FilePicker } from "../documents/add-dialog";

const MAX_MB = String(CLAIM_ATTACHMENT_MAX_BYTES / (1024 * 1024));

// Kept for the life of the page: a file whose answer was lost, given up and attached again to the same record, keeps its key.
const keys = createDocumentKeys();

/**
 * One file of a record (the receipt of an expense, GES-07; a file of a purchase, GES-10), sent through the documents library. The same file
 * for the same record keeps its Idempotency-Key while its answer is not known (R202). A file the rule refuses is never sent.
 */
export function useReceipt(kind: DocumentUploadKind) {
  const t = useTranslations("backoffice.documents.form");
  const files = useTranslations("backoffice.claims.files.problem");
  const { reload } = useSession();
  const [client] = useState(() => createFileClient());
  const [file, setFile] = useState<File | null>(null);
  const [problem, setProblem] = useState<DocumentRefusal | "unavailable" | null>(null);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [unsure, setUnsure] = useState(false);

  const refused = file
    ? fileError({ name: file.name, sizeBytes: file.size, type: file.type })
    : null;
  const text = (p: DocumentRefusal | "unavailable"): string =>
    p === "badDate"
      ? t("expiryInvalid")
      : p === "linkNotFound" || p === "forbidden" || p === "scanDown"
        ? t(`errors.${p}`)
        : files(p, { size: MAX_MB });
  const error = refused
    ? files(refused, { size: MAX_MB })
    : problem
      ? text(problem)
      : missing && !file
        ? t("fileRequired")
        : null;

  /** True once stored. */
  async function send(linkId: string): Promise<boolean> {
    setMissing(!file);
    if (!file || refused) return false;
    const fingerprint = JSON.stringify([
      linkId,
      file.name,
      file.size,
      file.type,
      file.lastModified,
    ]);
    setBusy(true);
    setProblem(null);
    const answer = await createDocument(
      client,
      { kind, linkId, expiresOn: "", file },
      keys.forAttempt(fingerprint),
    );
    setBusy(false);
    if (answer.status === "ok") {
      keys.done(fingerprint);
      return true;
    }
    if (answer.status === "unauthorized") {
      reload();
      return false;
    }
    const said = answer.status === "refused" ? answer.refusal : "unavailable";
    if (!keepsDocumentKey(said)) keys.done(fingerprint);
    if (said === "unavailable" || said === "busy") setUnsure(true);
    setProblem(said);
    return false;
  }

  return {
    file,
    busy,
    error,
    /** An answer was lost: that file may be stored, also after another one is chosen or refused. */
    unsure,
    /** A file is chosen and the rule refuses it. */
    refused: refused !== null,
    send,
    pick: (picked: File) => {
      setFile(picked);
      setProblem(null);
      setMissing(false);
    },
  };
}

export function ReceiptPicker({
  receipt,
  label,
  required,
}: {
  receipt: ReturnType<typeof useReceipt>;
  label: string;
  required: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <FilePicker
      inputRef={input}
      label={label}
      required={required}
      file={receipt.file}
      error={receipt.error}
      onPick={receipt.pick}
    />
  );
}
