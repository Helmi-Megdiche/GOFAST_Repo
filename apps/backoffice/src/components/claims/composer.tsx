"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { CLAIM_MESSAGE_MAX_CHARS, claimMessageProblem } from "@fastgo/domain";
import { Alert, Button, Checkbox, Chip, Field, Textarea } from "@fastgo/ui";
import { sendMessage, type ClaimRefusal, type MessageInput, type Ticket } from "@/lib/claims";
import { StepFields } from "../step-fields";
import { useStepWith } from "../use-step";
import { AttachButton, AttachHint, ComposerFileList, useComposerFiles } from "./composer-files";
import { TemplatePicker } from "./template-picker";

type Mode = "reply" | "note";

/**
 * The box under the messages. A resolved claim (R804) and a contact request take internal notes only. A refusal or a cut keeps the text
 * and the files; the retry of the same content keeps its key (R202), and after a lost answer nothing else can be sent: the person sends the
 * same again, or clears the box once the claim has been read.
 */
export function Composer({
  ticket,
  onChanged,
  onCleared,
}: {
  ticket: Ticket;
  /** Reads the claim again: null when it could not be read. */
  onChanged: () => Promise<Ticket | null>;
  /** The box was cleared, or is gone: the focus needs a place. */
  onCleared: () => void;
}) {
  const t = useTranslations("backoffice.claims.composer");
  const [mode, setMode] = useState<Mode>("reply");
  const [text, setText] = useState("");
  const [awaits, setAwaits] = useState(false);
  const [picking, setPicking] = useState(false);
  const [problem, setProblem] = useState<ReturnType<typeof claimMessageProblem>>(null);
  const [stopped, setStopped] = useState(false);
  const files = useComposerFiles();
  const hintId = useId();
  const attachBox = useRef<HTMLDivElement>(null);
  const claims = useTranslations("backoffice.claims");
  const form = useTranslations("backoffice.payments.form");
  const step = useStepWith<{ id: string }, ClaimRefusal>((refusal) =>
    refusal === "unavailable" ? t("unsure") : claims(`errors.${refusal}`),
  );
  const { busy, error, unsure, giveUp, run } = step;
  // While an earlier send may have written, other content would be a second message (R202).
  const locked = busy || unsure;
  /** The messages on screen when this one was first sent. */
  const known = useRef(ticket.messages);
  const [checking, setChecking] = useState(false);
  const [unread, setUnread] = useState(false);
  const noteOnly = ticket.contact !== null || ticket.state === "resolved";
  // An answer already started when a colleague resolves the claim (seen live) stays an answer, held until the claim is reopened or the
  // person makes it a note: it never becomes one by itself.
  const held =
    ticket.state === "resolved" &&
    ticket.contact === null &&
    mode === "reply" &&
    (text !== "" || files.files.length > 0);
  const shown: Mode = noteOnly && !held ? "note" : mode;
  // Shown with a kept text once the person may no longer write; `can_act` is false on an archived claim.
  const closed = !ticket.can_act;
  const gone = closed && !text && !error && !files.files.length;
  const wasGone = useRef(gone);
  /** The box was the last to have the focus, before a send disabled what had it, or the person went to another window. */
  const inBox = useRef(false);
  useEffect(() => {
    // Only then: the page must not move under a person who is reading.
    const lost = inBox.current && document.activeElement === document.body;
    if (gone && !wasGone.current && lost) onCleared();
    if (gone) inBox.current = false;
    wasGone.current = gone;
  }, [gone, onCleared]);
  if (gone) return null;

  // What is typed or attached stays what it was typed as, when a resolved claim is reopened (T30).
  const type = (value: string) => {
    setMode(shown);
    setText(value);
    setProblem(null);
  };
  function clear() {
    setText("");
    setAwaits(false);
    files.clear();
  }
  async function startOver() {
    setChecking(true);
    setUnread(false);
    const read = await onChanged();
    setChecking(false);
    setUnread(!read);
    if (!read) return;
    // An older message with the same words proves nothing.
    const added = read.messages.filter((m) => !known.current.some((before) => before.id === m.id));
    giveUp(added.some((message) => message.body.trim() === text.trim()));
    clear();
    onCleared();
  }
  async function send() {
    setUnread(false);
    const found = claimMessageProblem(text);
    setProblem(found);
    setMode(shown);
    // Never sent without a file that was picked.
    setStopped(files.failed);
    if (found || files.failed || files.uploading) return;
    if (!unsure) known.current = ticket.messages;
    const body: MessageInput = {
      message: text,
      ...(files.ids.length ? { attachment_ids: files.ids } : {}),
      ...(shown === "note" ? { internal: true } : awaits ? { awaits_client: true } : {}),
    };
    const sent = await run(
      `${ticket.ref} ${JSON.stringify(body)}`,
      (client, key) => sendMessage(client, ticket.ref, body, key),
      (refusal) => {
        if (refusal === "attachmentNotFound") files.expire();
        // Said by the error: the text can only be a note now.
        if (refusal === "resolved") setMode("note");
        void onChanged();
      },
    );
    if (!sent) return;
    clear();
    void onChanged();
  }

  return (
    <div
      className="flex flex-col gap-3 border-t border-line pt-4"
      onFocus={() => (inBox.current = true)}
      onBlur={(e) => {
        const stays = e.target.matches(":disabled") || document.activeElement === e.target;
        if (!stays) inBox.current = false;
      }}
    >
      {/* After a lost answer the same message can still be sent again: these would say the opposite. */}
      {closed && !unsure ? <Alert tone="info">{t("closed")}</Alert> : null}
      {!closed && ticket.contact ? <p className="text-sm text-muted">{t("contactOnly")}</p> : null}
      {!closed && held && !unsure ? <Alert tone="warning">{t("resolvedOnly")}</Alert> : null}
      {!closed && !ticket.contact && noteOnly && !held ? (
        <p className="text-sm text-muted">{t("resolvedOnly")}</p>
      ) : null}
      <StepFields step={step} send="claim-send" className="flex flex-col gap-3">
        {closed ? null : (
          <div role="group" aria-label={t("modes")} className="flex flex-wrap gap-2">
            {noteOnly ? null : (
              <Chip aria-pressed={shown === "reply"} onClick={() => setMode("reply")}>
                {t("reply")}
              </Chip>
            )}
            <Chip aria-pressed={shown === "note"} onClick={() => setMode("note")}>
              {t("note")}
            </Chip>
            {noteOnly ? null : (
              <Chip data-templates aria-expanded={picking} onClick={() => setPicking(!picking)}>
                {t("templates")}
              </Chip>
            )}
          </div>
        )}
        {picking && !closed && !noteOnly ? (
          <TemplatePicker
            locale={ticket.customer?.locale ?? "fr"}
            onPick={(body) => {
              type(text ? `${text}\n${body}` : body);
              setPicking(false);
            }}
          />
        ) : null}
        <Field
          label={t(shown === "note" ? "noteLabel" : "replyLabel")}
          error={
            problem === "minLength"
              ? t("required")
              : problem === "maxLength"
                ? t("tooLong", { max: String(CLAIM_MESSAGE_MAX_CHARS) })
                : problem
                  ? t("invalidText")
                  : undefined
          }
        >
          <Textarea
            dir="auto"
            readOnly={closed}
            value={text}
            // The box keeps the kind it had when it was entered: a claim reopened meanwhile never makes a note an answer (T30).
            onFocus={() => setMode(shown)}
            onChange={(e) => type(e.target.value)}
            className={shown === "note" ? "border-warning bg-warning-light" : ""}
          />
        </Field>
        <ComposerFileList
          state={files}
          toClient={shown === "reply" && !closed}
          readOnly={closed}
          disabled={locked}
          onControlGone={() => attachBox.current?.querySelector("button")?.focus()}
        />
      </StepFields>
      {stopped && files.failed ? <Alert tone="error">{t("filesFirst")}</Alert> : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
      {unsure && unread ? <Alert tone="error">{claims("error")}</Alert> : null}
      <div className="flex flex-wrap items-center gap-3">
        {closed ? null : (
          <AttachButton
            boxRef={attachBox}
            hintId={hintId}
            disabled={locked}
            onOpen={() => setMode(shown)}
            onPick={(picked) => {
              setMode(shown);
              setStopped(false);
              files.add(picked);
            }}
          />
        )}
        {shown === "reply" && !closed ? (
          <Checkbox
            label={t("awaits")}
            checked={awaits}
            disabled={locked}
            onChange={(e) => setAwaits(e.target.checked)}
          />
        ) : null}
        <div className="ms-auto flex flex-wrap justify-end gap-3">
          {unsure ? (
            <Button
              variant="ghost"
              disabled={busy}
              aria-busy={checking}
              aria-disabled={checking || undefined}
              onClick={() => {
                if (!checking) void startOver();
              }}
            >
              {form("startOver")}
            </Button>
          ) : null}
          <Button
            id="claim-send"
            onClick={() => void send()}
            // After a lost answer the same message can go again, whatever became of the claim: the server says if it has it.
            disabled={busy || checking || files.uploading || (!unsure && (closed || held))}
            aria-busy={busy}
          >
            {t(shown === "note" ? "addNote" : "send")}
          </Button>
        </div>
      </div>
      {closed ? null : <AttachHint id={hintId} />}
    </div>
  );
}
