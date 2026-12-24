"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog, Field, Input, Ltr, cn } from "@fastgo/ui";
import type { ApiClient } from "@/lib/api";
import {
  fetchPeople,
  type ItemsAnswer,
  type StaffError,
  type StaffErrors,
  type StaffField,
  type WriteAnswer,
} from "@/lib/staff";
import { splitMinutes } from "@/lib/tunis-time";
import { useSession } from "../session";

// GES-06 (screen A26): what the tabs, the dialogs and the file page share.

export type Failure = Exclude<WriteAnswer<never>["status"], "ok" | "refused" | "unauthorized">;
export type Problem = Failure | "form";

/** One write of a form or a confirmation: busy, the errors under the fields and for the whole form. A 401 asks the session to read again. */
export function useHrWrite() {
  const { client, reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<StaffErrors>({});
  const [problem, setProblem] = useState<Problem | null>(null);
  const sending = useRef(false);
  /** The page may no longer say what the server holds. */
  const stale = useRef(false);

  async function run<T>(
    send: (client: ApiClient) => Promise<WriteAnswer<T>>,
  ): Promise<{ item: T } | null> {
    if (sending.current) return null;
    sending.current = true;
    setBusy(true);
    setErrors({});
    setProblem(null);
    const answer = await send(client);
    sending.current = false;
    setBusy(false);
    if (answer.status === "ok") return { item: answer.item };
    if (answer.status === "unauthorized") reload();
    else if (answer.status === "refused") {
      setErrors(answer.errors);
      setProblem(answer.form ? "form" : null);
      if (answer.errors.status === "alreadyDecided" || answer.errors.ended_at === "alreadyEnded")
        stale.current = true;
    } else {
      setProblem(answer.status);
      if (answer.status === "unsure" || answer.status === "notFound") stale.current = true;
    }
    return null;
  }
  const clear = () => {
    setErrors({});
    setProblem(null);
  };
  return { client, busy, errors, setErrors, problem, run, clear, stale };
}

export function useStaffError() {
  const t = useTranslations("backoffice.hr.errors");
  return (error: StaffError | undefined) => (error ? t(error) : undefined);
}

export function useErrorOf(errors: StaffErrors) {
  const say = useStaffError();
  return (field: StaffField) => say(errors[field]);
}

export function ProblemAlert({ problem }: { problem: Problem | null }) {
  const t = useTranslations("backoffice.hr.failures");
  return problem ? <Alert tone="error">{t(problem)}</Alert> : null;
}

/** A date or a time typed in part reads as "" but is not an emptied field: it is refused and nothing is sent. */
export function incompleteInputs(container: HTMLElement | null): StaffErrors {
  const found: StaffErrors = {};
  for (const input of container?.querySelectorAll<HTMLInputElement>(
    'input[type="date"], input[type="time"]',
  ) ?? [])
    if (input.validity.badInput)
      found[input.name as StaffField] = input.type === "date" ? "dateIncomplete" : "time";
  return found;
}

/** After a refusal the focus goes to the first field in error. */
export function useFocusFirstError(errors: StaffErrors) {
  const ref = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (Object.values(errors).some(Boolean))
      ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors]);
  return ref;
}

/** The dialog of a form. It is mounted while open. */
export function HrDialog({
  title,
  submit,
  busy,
  errors,
  problem,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  submit: string;
  busy: boolean;
  errors: StaffErrors;
  problem: Problem | null;
  /** `incomplete`: the dates and times typed in part. */
  onSubmit: (incomplete: StaffErrors) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const t = useTranslations("backoffice.hr.form");
  const body = useFocusFirstError(errors);
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      locked={busy}
      title={title}
      actions={
        <>
          <Button type="submit" variant="ghost" disabled={busy}>
            {t("cancel")}
          </Button>
          <Button
            onClick={() => onSubmit(incompleteInputs(body.current))}
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? t("sending") : submit}
          </Button>
        </>
      }
    >
      <fieldset ref={body} disabled={busy} className="flex min-w-0 flex-col gap-4 py-1 text-start">
        {children}
        <ProblemAlert problem={problem} />
      </fieldset>
    </Dialog>
  );
}

/** Whole hours and minutes, "152 h 30". */
export function Hours({ minutes }: { minutes: number }) {
  const t = useTranslations("backoffice.hr.clocking");
  const split = splitMinutes(minutes);
  return (
    <span className="whitespace-nowrap tabular-nums">
      {t.rich("hours", {
        h: () => <Ltr>{split.hours}</Ltr>,
        m: () => <Ltr>{split.minutes}</Ltr>,
      })}
    </span>
  );
}

const DEBOUNCE_MS = 300;
const MIN = 2;

/**
 * A combobox over a search of names (the accounts without a file, the people). What is typed stays in the component: never in the address.
 * Down and Up move in the list, Enter chooses, Escape closes it.
 */
export function SearchSelect<T extends { id: string }>({
  label,
  hint,
  error,
  required,
  text,
  chosen,
  search,
  nameOf,
  detailOf,
  onText,
  onChoose,
}: {
  label: string;
  hint?: string;
  error?: string;
  required?: boolean;
  text: string;
  chosen: boolean;
  search: (client: ApiClient, q: string) => Promise<ItemsAnswer<T>>;
  nameOf: (item: T) => string;
  detailOf?: (item: T) => ReactNode;
  /** The text typed; a choice made before no longer holds. */
  onText: (text: string) => void;
  onChoose: (item: T) => void;
}) {
  const t = useTranslations("backoffice.hr.search");
  const { client, reload } = useSession();
  const listId = useId();
  const [found, setFound] = useState<{ q: string; items: T[] | null } | null>(null);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const q = text.trim();
  const searching = !chosen && q.length >= MIN;
  // An answer for an older text is not shown.
  const answer = searching && found?.q === q ? found : null;
  const items = answer?.items ?? [];
  const shown = open && items.length > 0;

  useEffect(() => {
    if (!searching) return;
    let live = true;
    const timer = setTimeout(() => {
      void search(client, q).then((got) => {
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
    // `search` is rebuilt on each render; `q` says when to ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, reload, searching, q]);

  useEffect(() => {
    if (shown) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [shown, active, listId]);

  function choose(item: T) {
    setOpen(false);
    onChoose(item);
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
      const item = items[active];
      if (item) choose(item);
    }
  }

  const status = !searching
    ? null
    : !answer
      ? t("searching")
      : answer.items === null
        ? t("failed")
        : items.length === 0
          ? t("noResult")
          : null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Field label={label} hint={hint} error={error} required={required}>
        <Input
          ref={input}
          role="combobox"
          aria-expanded={shown}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={shown ? `${listId}-${active}` : undefined}
          autoComplete="off"
          dir="auto"
          maxLength={100}
          value={text}
          onChange={(e) => {
            onText(e.target.value);
            setOpen(true);
          }}
          onKeyDown={onKeyDown}
          onBlur={() => setOpen(false)}
          onFocus={() => setOpen(true)}
        />
      </Field>
      <ul
        id={listId}
        role="listbox"
        aria-label={label}
        className={cn(
          "max-h-48 overflow-y-auto rounded-md border border-line bg-surface",
          !shown && "hidden",
        )}
      >
        {items.map((item, index) => (
          <li
            key={item.id}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === active}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => choose(item)}
            className="flex cursor-pointer flex-wrap items-center justify-between gap-x-3 px-3 py-2.5 text-sm text-ink aria-selected:bg-fill-subtle aria-selected:font-semibold hover:bg-fill-subtle"
          >
            <bdi>{nameOf(item)}</bdi>
            {detailOf ? <span className="text-2xs text-muted">{detailOf(item)}</span> : null}
          </li>
        ))}
      </ul>
      <p role="status" className="text-2xs text-muted empty:hidden">
        {status}
        {answer && items.length ? (
          <span className="sr-only">
            {t.rich("results", { count: items.length, n: () => <>{items.length}</> })}
          </span>
        ) : null}
      </p>
    </div>
  );
}

export type Person = { id: string; name: string };

/** "Personne": whom a leave or a shift is recorded for. */
export function PersonSearch({
  person,
  error,
  onChange,
}: {
  person: Person | null;
  error?: string;
  onChange: (person: Person | null) => void;
}) {
  const t = useTranslations("backoffice.hr.search");
  const [text, setText] = useState(person?.name ?? "");
  return (
    <SearchSelect
      label={t("person")}
      hint={t("personHint")}
      error={error}
      required
      text={text}
      chosen={person !== null}
      search={fetchPeople}
      nameOf={(file) => file.full_name}
      detailOf={(file) => (file.job ? <bdi>{file.job}</bdi> : null)}
      onText={(next) => {
        setText(next);
        if (person) onChange(null);
      }}
      onChoose={(file) => {
        setText(file.full_name);
        onChange({ id: file.id, name: file.full_name });
      }}
    />
  );
}
