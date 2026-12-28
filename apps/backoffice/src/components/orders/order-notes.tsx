"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Textarea } from "@fastgo/ui";
import {
  NOTES_PER_ORDER,
  NOTE_MAX_CHARS,
  addOrderNote,
  fetchOrderNotes,
  noteProblem,
  type NoteRefusal,
  type OrderNote,
} from "@/lib/order-notes";
import { DateTime } from "../format";
import { StepFields } from "../step-fields";
import { useCreateStepWith } from "../use-step";
import { Loading, ReadError } from "./read-states";
import { useRead } from "./use-read";

/**
 * The note being written: its text, its attempt and what was said about it. The screen of the order holds it, not the card: after a confirm
 * or a cancel the order is read again and the card is drawn anew, and a note cut or still being sent must keep its key (R202), or it would
 * be added twice, for good.
 */
export function useNoteDraft(orderId: string) {
  const t = useTranslations("backoffice.orders.detail.notes");
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<ReturnType<typeof noteProblem>>(null);
  /** How many notes this screen added: the card reads the list again at each. */
  const [count, setCount] = useState(0);
  const [added, setAdded] = useState(false);
  const message = (refusal: NoteRefusal) =>
    t(`errors.${refusal}`, {
      max: String(refusal === "tooManyNotes" ? NOTES_PER_ORDER : NOTE_MAX_CHARS),
    });
  const step = useCreateStepWith<{ id: string }, NoteRefusal>(message);
  const { busy, error, setError, unsure, giveUp, run } = step;
  // A ref, not `busy`: two clicks in the same tick must not add two notes.
  const sending = useRef(false);

  /** The notes on screen when this text was first sent; null when they were not read. */
  const known = useRef<OrderNote[] | null>(null);

  async function add(shown: OrderNote[] | null) {
    if (sending.current) return;
    if (!unsure) known.current = shown;
    setAdded(false);
    setError(null);
    const found = noteProblem(text);
    setProblem(found);
    if (found) return;
    sending.current = true;
    // Sent trimmed, as the server keeps it: the route's `maxLength` then counts what the form counted.
    const body = text.trim();
    const note = await run(`${orderId} ${body}`, (client, key) =>
      addOrderNote(client, orderId, body, key),
    );
    sending.current = false;
    if (!note) return;
    setText("");
    setAdded(true);
    setCount((n) => n + 1);
  }
  const type = (value: string) => {
    setText(value);
    setProblem(null);
    setAdded(false);
  };
  /** Gives up a note whose answer was lost: only once the notes have been read, so the person sees if it is there. */
  const clear = (read: OrderNote[]) => {
    const before = known.current;
    // An older note with the same words proves nothing.
    const added = (note: OrderNote) => before !== null && !before.some((b) => b.id === note.id);
    giveUp(read.some((note) => added(note) && note.text === text.trim()));
    type("");
  };
  return {
    text,
    type,
    problem: problem && message(problem),
    error,
    busy,
    unsure,
    added,
    count,
    add,
    clear,
  };
}
export type NoteDraft = ReturnType<typeof useNoteDraft>;

/**
 * ZB7 BO-08 (mockup A03 "Note interne"): the staff's notes on the order, for everyone who opens it (DR03). A note is added, never changed
 * or removed. Its own read, so its failure stays in this card. A refusal or a cut keeps the text; the retry of the same text keeps its key,
 * and the text is locked while an earlier send may have added it (R202): another text would be a second note.
 */
export function OrderNotes({ orderId, draft }: { orderId: string; draft: NoteDraft }) {
  const t = useTranslations("backoffice.orders.detail.notes");
  const form = useTranslations("backoffice.payments.form");
  const { text, type, problem, error, busy, unsure, added, count, add, clear } = draft;
  // Quietly: the notes shown stay until the new list is there.
  const { answer, reload, refresh } = useRead(
    (client) => fetchOrderNotes(client, orderId),
    `order-notes:${orderId}`,
  );
  const seen = useRef(count);
  useEffect(() => {
    if (seen.current === count) return;
    seen.current = count;
    void refresh();
  }, [count, refresh]);
  const title = useRef<HTMLHeadingElement>(null);
  const [checking, setChecking] = useState(false);
  const [unread, setUnread] = useState(false);
  async function startOver() {
    if (busy || checking) return;
    setChecking(true);
    setUnread(false);
    const read = await refresh();
    setChecking(false);
    setUnread(read?.status !== "ok");
    if (read?.status !== "ok") return;
    clear(read.items);
    title.current?.focus();
  }

  return (
    <Card as="section" aria-labelledby="notes-title" className="flex flex-col gap-3">
      <h2 id="notes-title" ref={title} tabIndex={-1} className="text-h4">
        {t("title")}
      </h2>
      <div className="flex flex-col gap-2">
        <StepFields step={draft} send="note-send">
          <Field label={<span className="sr-only">{t("label")}</span>} error={problem ?? undefined}>
            <Textarea
              dir="auto"
              placeholder={t("placeholder")}
              value={text}
              onChange={(e) => type(e.target.value)}
            />
          </Field>
        </StepFields>
        {error ? <Alert tone="error">{error}</Alert> : null}
        {unsure && unread ? <Alert tone="error">{t("error")}</Alert> : null}
        <div className="flex flex-wrap justify-end gap-2">
          {unsure ? (
            <Button
              size="sm"
              variant="ghost"
              aria-busy={checking}
              aria-disabled={busy || checking}
              onClick={() => void startOver()}
            >
              {form("startOver")}
            </Button>
          ) : null}
          <Button
            id="note-send"
            size="sm"
            variant="secondary"
            aria-busy={busy}
            aria-disabled={busy || checking}
            onClick={() => {
              if (checking) return;
              setUnread(false);
              void add(answer?.status === "ok" ? answer.items : null);
            }}
          >
            {t("add")}
          </Button>
        </div>
        <p role="status" className="sr-only">
          {added ? t("added") : ""}
        </p>
      </div>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : answer.items.length === 0 ? (
        <p className="text-sm text-muted">{t("empty")}</p>
      ) : (
        <ul aria-label={t("listLabel")} className="flex flex-col divide-y divide-row-line">
          {answer.items.map((note) => (
            <Note key={note.id} note={note} />
          ))}
        </ul>
      )}
    </Card>
  );
}

function Note({ note }: { note: OrderNote }) {
  const t = useTranslations("backoffice.orders.detail.notes");
  const date = () => <DateTime value={note.created_at} />;
  return (
    <li className="flex flex-col gap-1 py-3 last:pb-0">
      <p dir="auto" className="text-start text-sm wrap-anywhere whitespace-pre-wrap">
        {note.text}
      </p>
      <p className="text-2xs text-muted">
        {note.author_name === null
          ? date()
          : t.rich("by", { name: () => <bdi>{note.author_name}</bdi>, date })}
      </p>
    </li>
  );
}
