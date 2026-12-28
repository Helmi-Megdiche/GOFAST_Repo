"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  ATTACHMENT_TYPES,
  CLAIM_ATTACHMENT_MAX_BYTES,
  DOCUMENTS,
  fileError,
  type DocumentUploadKind,
} from "@fastgo/domain";
import { Alert, Button, Dialog, Field, Icon, Input, Select } from "@fastgo/ui";
import { createFileClient } from "@/lib/claim-files";
import {
  badExpiry,
  createDocument,
  createDocumentKeys,
  keepsDocumentKey,
  linkSetOf,
  uploadFieldOf,
  uploadTextKeyOf,
  type DocumentLinkOption,
  type DocumentRefusal,
  type FileTextProblem,
} from "@/lib/documents";
import { unsureAfter } from "@/lib/unavailable";
import { useSession } from "../session";
import { StepFields } from "../step-fields";
import { LinkSearch } from "./link-search";

const MAX_MB = String(CLAIM_ATTACHMENT_MAX_BYTES / (1024 * 1024));

type Problem = DocumentRefusal | "unavailable";
type Missing = { link?: boolean; file?: boolean };

/**
 * "Ajouter" (DR31). It stays mounted, so the Idempotency-Key of each upload whose answer was lost is used again for the same kind, link,
 * date and file (R202). While an earlier send may have stored the file the fields are locked: another value would be a second document. A
 * file the rule refuses is never sent.
 */
export function AddDocumentDialog({
  open,
  kinds,
  onClose,
  onAdded,
}: {
  open: boolean;
  /** The kinds the role may add, at least one. */
  kinds: DocumentUploadKind[];
  /** `stale`: an answer was lost, so the list may not say what the server holds. */
  onClose: (stale: boolean) => void;
  onAdded: () => void;
}) {
  const t = useTranslations("backoffice.documents");
  const files = useTranslations("backoffice.claims.files.problem");
  const { reload } = useSession();
  const [client] = useState(() => createFileClient());
  const keys = useRef(createDocumentKeys());
  const lost = useRef(false);
  const expiryInput = useRef<HTMLInputElement>(null);
  const first = kinds[0]!;
  const [kind, setKind] = useState<DocumentUploadKind>(first);
  const [link, setLink] = useState<DocumentLinkOption | null>(null);
  const [expiresOn, setExpiresOn] = useState("");
  const [dateRefused, setDateRefused] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [missing, setMissing] = useState<Missing>({});
  const [busy, setBusy] = useState(false);
  const [unsure, setUnsure] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  // A file the rule refuses, said at once.
  const refused = file
    ? fileError({ name: file.name, sizeBytes: file.size, type: file.type })
    : null;

  function reset() {
    setKind(first);
    setLink(null);
    setExpiresOn("");
    setDateRefused(false);
    setFile(null);
    setProblem(null);
    setMissing({});
    setUnsure(false);
  }

  async function submit() {
    const expiry = DOCUMENTS[kind].hasExpiry;
    // A date typed in part fires no change event: the field is asked at the time of sending.
    const field = expiryInput.current;
    const badDate = expiry && field !== null && badExpiry(field.value, field.validity.badInput);
    setMissing({ link: !link, file: !file });
    setDateRefused(badDate);
    if (badDate) field.focus();
    if (!link || !file || badDate || refused) return;
    const input = { kind, linkId: link.id, expiresOn: expiry ? expiresOn : "", file };
    const fingerprint = JSON.stringify([
      input.kind,
      input.linkId,
      input.expiresOn,
      file.name,
      file.size,
      file.type,
      file.lastModified,
    ]);
    setBusy(true);
    setProblem(null);
    const answer = await createDocument(client, input, keys.current.forAttempt(fingerprint));
    setBusy(false);
    if (answer.status === "ok") {
      keys.current.done(fingerprint);
      lost.current = false;
      reset();
      return onAdded();
    }
    if (answer.status === "unauthorized") return reload();
    const said = answer.status === "refused" ? answer.refusal : "unavailable";
    const kept = keepsDocumentKey(said);
    const mayBeStored = unsureAfter(false, said) || (unsure && kept);
    if (mayBeStored) lost.current = true;
    setUnsure(mayBeStored);
    if (!kept) keys.current.done(fingerprint);
    setProblem(said);
  }

  const text = (p: Problem): string => {
    const own = uploadTextKeyOf(p);
    return own ? t(`form.${own}`) : files(p as FileTextProblem, { size: MAX_MB });
  };
  const at = problem ? uploadFieldOf(problem) : null;
  const linkProblem =
    at === "link" ? text(problem!) : missing.link && !link ? t("form.linkRequired") : null;
  const fileProblem = refused
    ? files(refused, { size: MAX_MB })
    : at === "file"
      ? text(problem!)
      : missing.file && !file
        ? t("form.fileRequired")
        : null;
  const dateProblem = dateRefused || at === "expiry" ? t("form.expiryInvalid") : null;

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!open) return;
        reset();
        onClose(lost.current);
        lost.current = false;
      }}
      locked={busy}
      title={t("form.title")}
      actions={
        <>
          <Button type="submit" variant="ghost" disabled={busy}>
            {t("form.cancel")}
          </Button>
          <Button id="document-send" onClick={() => void submit()} disabled={busy} aria-busy={busy}>
            {busy ? t("form.sending") : t("form.submit")}
          </Button>
        </>
      }
    >
      {open ? (
        <StepFields
          step={{ busy, unsure }}
          send="document-send"
          className="flex flex-col gap-4 text-start"
        >
          <Field label={t("form.kind")} required>
            <Select
              value={kind}
              onChange={(e) => {
                const next = e.target.value as DocumentUploadKind;
                // RV-05: a choice made for another type or another set of records does not follow the new kind.
                if (linkSetOf(next) !== linkSetOf(kind)) setLink(null);
                if (!DOCUMENTS[next].hasExpiry) {
                  setExpiresOn("");
                  setDateRefused(false);
                }
                setKind(next);
                setProblem(null);
                setMissing({});
              }}
            >
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {t(`kinds.${k}`)}
                </option>
              ))}
            </Select>
          </Field>
          <LinkSearch
            key={linkSetOf(kind)}
            kind={kind}
            chosen={link}
            onChoose={(option) => {
              setLink(option);
              setProblem(null);
            }}
            error={linkProblem}
          />
          {DOCUMENTS[kind].hasExpiry ? (
            <Field label={t("form.expiry")} error={dateProblem ?? undefined}>
              <Input
                ref={expiryInput}
                type="date"
                max="9999-12-31"
                dir="ltr"
                value={expiresOn}
                onChange={(e) => {
                  setExpiresOn(e.target.value);
                  setDateRefused(false);
                  setProblem(null);
                }}
              />
            </Field>
          ) : null}
          <FilePicker
            inputRef={picker}
            file={file}
            error={fileProblem}
            onPick={(picked) => {
              setFile(picked);
              setProblem(null);
            }}
          />
          {problem && at === null ? <Alert tone="error">{text(problem)}</Alert> : null}
        </StepFields>
      ) : null}
    </Dialog>
  );
}

/** The browser's own file control speaks its own language: ours is a button over a real input kept off screen. */
export function FilePicker({
  inputRef,
  file,
  error,
  label,
  required = true,
  onPick,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  file: File | null;
  error: string | null;
  /** The name of the field, "Fichier" when not given. */
  label?: string;
  required?: boolean;
  onPick: (file: File) => void;
}) {
  const t = useTranslations("backoffice.documents.form");
  return (
    <div
      role="group"
      aria-labelledby="document-file-label"
      className="flex min-w-0 flex-col gap-1.5"
    >
      <span id="document-file-label" className="text-xs font-medium text-ink">
        {label ?? t("file")}
        {required ? (
          <>
            {" "}
            <span className="sr-only">{t("requiredLabel")}</span>
            <span aria-hidden="true" className="ms-0.5 text-danger">
              *
            </span>
          </>
        ) : null}
      </span>
      <input
        ref={inputRef}
        type="file"
        accept={ATTACHMENT_TYPES.join(",")}
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={(e) => {
          const picked = e.target.files?.[0];
          // The same file can be picked again.
          e.target.value = "";
          if (picked) onPick(picked);
        }}
      />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          aria-describedby={error ? "document-file-hint document-file-error" : "document-file-hint"}
          onClick={() => inputRef.current?.click()}
        >
          <Icon name="ul" size="sm" />
          {t(file ? "change" : "choose")}
        </Button>
        {file ? (
          <bdi dir="ltr" data-picked className="min-w-0 text-sm font-semibold break-all text-ink">
            {file.name}
          </bdi>
        ) : null}
      </div>
      <p id="document-file-hint" className="text-2xs text-muted">
        {t("fileHint", { size: MAX_MB })}
      </p>
      {error ? (
        <p
          id="document-file-error"
          role="alert"
          className="flex items-center gap-1.5 text-2xs font-medium text-danger"
        >
          <Icon name="warn" size="sm" />
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}
