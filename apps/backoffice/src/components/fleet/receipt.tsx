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
import { useSession } from "../session";
import { FilePicker } from "../documents/add-dialog";

const MAX_MB = String(CLAIM_ATTACHMENT_MAX_BYTES / (1024 * 1024));

// Kept for the life of the page: a receipt whose answer was lost, given up and attached again to the same expense, keeps its key.
const keys = createDocumentKeys();

/**
 * The receipt of an expense, sent through the documents library (GES-07). The same file for the same expense keeps its Idempotency-Key
 * while its answer is not known (R202). A file the rule refuses is never sent.
 */
export function useReceipt() {
  const t = useTranslations("backoffice.documents.form");
  const files = useTranslations("backoffice.claims.files.problem");
  const { reload } = useSession();
  const [client] = useState(() => createFileClient());
  const [file, setFile] = useState<File | null>(null);
  const [problem, setProblem] = useState<DocumentRefusal | "unavailable" | null>(null);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);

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
  async function send(expenseId: string): Promise<boolean> {
    setMissing(!file);
    if (!file || refused) return false;
    const fingerprint = JSON.stringify([
      expenseId,
      file.name,
      file.size,
      file.type,
      file.lastModified,
    ]);
    setBusy(true);
    setProblem(null);
    const answer = await createDocument(
      client,
      { kind: "expense_receipt", linkId: expenseId, expiresOn: "", file },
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
    setProblem(said);
    return false;
  }

  return {
    file,
    busy,
    error,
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
  required,
}: {
  receipt: ReturnType<typeof useReceipt>;
  required: boolean;
}) {
  const t = useTranslations("backoffice.fleet.expenses");
  const input = useRef<HTMLInputElement>(null);
  return (
    <FilePicker
      inputRef={input}
      label={t("receipt")}
      required={required}
      file={receipt.file}
      error={receipt.error}
      onPick={receipt.pick}
    />
  );
}
