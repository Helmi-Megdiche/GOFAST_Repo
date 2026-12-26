"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslations } from "next-intl";
import { DOCUMENTS, type DocumentLinkType, type DocumentUploadKind } from "@fastgo/domain";
import { Field, Input, cn } from "@fastgo/ui";
import { fetchDocumentLinks, linkSetOf, type DocumentLinkOption } from "@/lib/documents";
import { useSession } from "../session";

const DEBOUNCE_MS = 300;
const MIN = 2;

type Found = { q: string; items: DocumentLinkOption[] | null };

/**
 * "Lié à": a combobox over GET /v1/document-links. Down and Up move in the list, Enter chooses, Escape closes it. The parent gives this a
 * new `key` when the set of things a kind may be linked to changes, so a choice never crosses sets.
 */
export function LinkSearch({
  kind,
  chosen,
  onChoose,
  error,
}: {
  kind: DocumentUploadKind;
  chosen: DocumentLinkOption | null;
  onChoose: (option: DocumentLinkOption | null) => void;
  error: string | null;
}) {
  const t = useTranslations("backoffice.documents.form");
  const { client, reload } = useSession();
  const listId = useId();
  const [text, setText] = useState(chosen?.label ?? "");
  const [found, setFound] = useState<Found | null>(null);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const q = text.trim();
  const searching = !chosen && q.length >= MIN;
  // An answer for an older text is not shown.
  const answer = searching && found?.q === q ? found : null;
  const items = answer?.items ?? [];
  const shown = open && items.length > 0;
  // The kinds of one set find the same things: the search is not asked again between them.
  const set = linkSetOf(kind);

  useEffect(() => {
    if (!searching) return;
    let live = true;
    const timer = setTimeout(() => {
      void fetchDocumentLinks(client, kind, q).then((got) => {
        if (!live) return;
        if (got.status === "unauthorized") return reload();
        setFound({ q, items: got.status === "ok" ? got.items : null });
        setActive(0);
      });
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `kind` is read through `set`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, reload, searching, q, set]);

  // The list scrolls: the option the keys are on stays in sight.
  useEffect(() => {
    if (shown) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [shown, active, listId]);

  function choose(option: DocumentLinkOption) {
    setText(option.label);
    setOpen(false);
    onChoose(option);
    input.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape" && shown) {
      // Only the list closes: the dialog stays.
      e.preventDefault();
      setOpen(false);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!items.length) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive(shown ? (active + step + items.length) % items.length : 0);
      setOpen(true);
    } else if (e.key === "Enter" && shown) {
      e.preventDefault();
      const option = items[active];
      if (option) choose(option);
    }
  }

  const status = !searching
    ? null
    : !answer
      ? t("searching")
      : answer.items === null
        ? t("searchFailed")
        : items.length === 0
          ? t("noResult")
          : null;
  // A tracking number or a phone stays left to right; a name follows its own direction.
  const direction = kind === "order_document" ? "ltr" : "auto";
  return (
    <div className="flex flex-col gap-1.5">
      <Field
        label={t(`link.${kind === "contract" ? "company" : linkType(kind)}`)}
        required
        hint={t("linkHint")}
        error={error ?? undefined}
      >
        <Input
          ref={input}
          role="combobox"
          aria-expanded={shown}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={shown ? `${listId}-${active}` : undefined}
          autoComplete="off"
          dir={text ? direction : undefined}
          maxLength={100}
          value={text}
          onKeyDown={onKeyDown}
          onChange={(e) => {
            setText(e.target.value);
            setOpen(true);
            if (chosen) onChoose(null);
          }}
        />
      </Field>
      <ul
        id={listId}
        role="listbox"
        aria-label={t(`link.${kind === "contract" ? "company" : linkType(kind)}`)}
        className={cn(
          "max-h-48 overflow-y-auto rounded-md border border-line bg-surface",
          !shown && "hidden",
        )}
      >
        {items.map((option, i) => (
          <li
            key={option.id}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={i === active}
            // The focus stays in the field.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => choose(option)}
            className="cursor-pointer px-3 py-2.5 text-sm text-ink aria-selected:bg-fill-subtle aria-selected:font-semibold hover:bg-fill-subtle"
          >
            <bdi dir={direction}>{option.label}</bdi>
          </li>
        ))}
      </ul>
      <p role="status" className="text-2xs text-muted empty:hidden">
        {status}
        {answer && items.length ? (
          <span className="sr-only">
            {t.rich("results", { count: items.length, n: (chunks) => <>{chunks}</> })}
          </span>
        ) : null}
      </p>
    </div>
  );
}

// A contract is asked as "company", its own label.
/** No kind that is uploaded is linked to a claim. */
const linkType = (kind: DocumentUploadKind) =>
  DOCUMENTS[kind].link as Exclude<DocumentLinkType, "claim">;
