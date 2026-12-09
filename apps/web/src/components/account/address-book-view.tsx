"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, Dialog, Field, Icon, Input, Ltr } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { AuthRequiredError } from "@/lib/api/errors";
import { signInUrl } from "@/lib/api/unauthorized";
import type { SavedAddress, SavedRecipient } from "@/lib/data/address-book";
import { addressBookPort } from "@/lib/data";
import type { BookResult } from "@/lib/data/ports";
import type { Session } from "@/lib/data/session";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { maskPhone } from "@fastgo/domain";
import { seedFromSavedRecipient } from "@/lib/order/saved";
import { useLoader } from "./use-loader";

type BookData = { addresses: SavedAddress[]; recipients: SavedRecipient[] };

/**
 * C08 (ESP-02, CMD-02): the saved addresses and the saved recipients of the account. One loading
 * state for both lists; if either call fails the whole screen shows the error (RV-28). The lists are
 * never copied into component state: every change reloads them from the port (R902).
 */
export function AddressBookView() {
  const t = useTranslations("addressBook");
  const { state, reload } = useLoader(
    (session) =>
      addressBookPort()
        .list(session)
        .then((book) => ({ session, book })),
    "book",
  );

  if (state.status === "loading") {
    return (
      <p aria-busy="true" className="text-muted">
        {t("loading")}
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <Alert tone="error">
        <span className="flex flex-col items-start gap-2">
          {t("error.title")}
          <Button size="sm" variant="secondary" onClick={reload}>
            {t("error.retry")}
          </Button>
        </span>
      </Alert>
    );
  }
  return <Book session={state.data.session} book={state.data.book} reload={reload} />;
}

type Removing = { kind: "address" | "recipient"; id: string } | null;

/** What a save tells the form: keep it open with errors, or close it. */
type SaveOutcome =
  | { status: "ok" }
  | { status: "gone" }
  | { status: "auth" }
  | { status: "forbidden" }
  | { status: "invalid"; fields: string[] }
  | { status: "failed" };

/** A 401 was answered by the redirect to sign-in: nothing else is shown while the page changes. */
type Redirecting = { status: "auth" };

function Book({ session, book, reload }: { session: Session; book: BookData; reload: () => void }) {
  const t = useTranslations("addressBook");
  const tErrors = useTranslations("apiErrors");
  const locale = useLocale();
  const router = useRouter();
  const { addresses, recipients } = book;
  // "new", an address id being edited, or nothing.
  const [editing, setEditing] = useState<"new" | string | null>(null);
  const [removing, setRemoving] = useState<Removing>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const focusAdd = () => document.getElementById("address-add")?.focus();

  /** 401 sends the person to sign-in (and says so: no message); a 5xx or a cut is null (the form stays filled). */
  async function run<T>(
    call: () => Promise<BookResult<T>>,
  ): Promise<BookResult<T> | Redirecting | null> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof AuthRequiredError) {
        window.location.assign(signInUrl(locale, window.location.pathname));
        return { status: "auth" };
      }
      return null;
    }
  }

  async function save(values: AddressValues): Promise<SaveOutcome> {
    const port = addressBookPort();
    const target = editing;
    const result = await run(() =>
      target === "new" || target === null
        ? port.createAddress(session, values)
        : port.updateAddress(session, target, values),
    );
    if (result?.status === "ok") {
      setProblem(null);
      setEditing(null);
      setNotice(t("form.saved"));
      reload();
      focusAdd();
      return { status: "ok" };
    }
    if (result?.status === "auth") return { status: "auth" };
    if (result?.status === "forbidden") return { status: "forbidden" };
    if (result?.status === "invalid") return { status: "invalid", fields: result.fields };
    if (result?.status === "notFound") {
      // Removed in another tab: say so, close the form and show the real list.
      setProblem(null);
      setEditing(null);
      setNotice(t("gone"));
      reload();
      focusAdd();
      return { status: "gone" };
    }
    return { status: "failed" };
  }

  const confirmRemove = async () => {
    if (!removing) return;
    const target = removing;
    const port = addressBookPort();
    const result = await run(() =>
      target.kind === "address"
        ? port.deleteAddress(session, target.id)
        : port.deleteRecipient(session, target.id),
    );
    if (result?.status === "auth") return;
    // N1: a 404 means it is already gone, which is what the person wanted: not a red error.
    if (result?.status === "ok" || result?.status === "notFound") {
      setProblem(null);
      setNotice(result.status === "notFound" ? t("gone") : null);
      reload();
      // The removed card is gone: the focus goes back to the page's heading, not to nothing.
      document.getElementById("address-book-title")?.focus();
    } else {
      setNotice(null);
      setProblem(result?.status === "forbidden" ? tErrors("ACCESS_DENIED") : t("removeFailed"));
    }
  };

  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="addresses-title" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="addresses-title" className="text-lead font-semibold">
            {t("addresses.title")}
          </h2>
          <Button
            id="address-add"
            onClick={() => {
              setNotice(null);
              setEditing("new");
            }}
          >
            <Icon name="plus" />
            {t("addresses.add")}
          </Button>
        </div>
        <p role="status" className="text-sm font-medium text-success">
          {notice}
        </p>
        {problem ? <Alert tone="error">{problem}</Alert> : null}
        {editing ? (
          <AddressForm
            key={editing}
            initial={addresses.find((a) => a.id === editing) ?? null}
            onCancel={() => {
              setEditing(null);
              focusAdd();
            }}
            onSave={save}
          />
        ) : null}
        {addresses.length === 0 && !editing ? (
          <p className="text-muted">{t("addresses.empty")}</p>
        ) : (
          <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {addresses.map((address) => (
              <li key={address.id} className="min-w-0">
                <Card className="flex h-full flex-col gap-2">
                  <Icon name="pin" />
                  <h3 className="text-h4">
                    <bdi>{address.label}</bdi>
                  </h3>
                  <p className="text-sm text-muted">
                    <bdi>{address.text}</bdi>
                  </p>
                  {address.landmark ? (
                    <p className="text-sm text-muted">
                      {t.rich("addresses.landmark", {
                        landmark: () => <bdi>{address.landmark}</bdi>,
                      })}
                    </p>
                  ) : null}
                  <div className="mt-auto flex flex-wrap gap-2 pt-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t("addresses.editLabel", { label: address.label })}
                      onClick={() => {
                        setNotice(null);
                        setEditing(address.id);
                      }}
                    >
                      <Icon name="edit" size="sm" />
                      {t("addresses.edit")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t("addresses.removeLabel", { label: address.label })}
                      onClick={() => setRemoving({ kind: "address", id: address.id })}
                    >
                      {t("addresses.remove")}
                    </Button>
                  </div>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="recipients-title" className="flex flex-col gap-4">
        <h2 id="recipients-title" className="text-lead font-semibold">
          {t("recipients.title")}
        </h2>
        {recipients.length === 0 ? (
          <p className="text-muted">{t("recipients.empty")}</p>
        ) : (
          <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {recipients.map((recipient) => (
              <li key={recipient.id} className="min-w-0">
                <Card className="flex h-full flex-col gap-2">
                  <Icon name="user" />
                  <h3 className="text-h4">
                    <bdi>{recipient.name}</bdi>
                  </h3>
                  <p className="text-sm text-muted">
                    <bdi>{recipient.address}</bdi>
                  </p>
                  <p className="text-sm text-muted">
                    <Ltr>{maskPhone(recipient.phone)}</Ltr>
                  </p>
                  <div className="mt-auto flex flex-wrap gap-2 pt-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t("recipients.sendToLabel", { name: recipient.name })}
                      onClick={() => {
                        void seedFromSavedRecipient(recipient).then(() =>
                          router.push("/commander"),
                        );
                      }}
                    >
                      {t("recipients.sendTo")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t("recipients.removeLabel", { name: recipient.name })}
                      onClick={() => setRemoving({ kind: "recipient", id: recipient.id })}
                    >
                      {t("recipients.remove")}
                    </Button>
                  </div>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </section>

      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={
          removing?.kind === "recipient"
            ? t("removeDialog.recipientTitle")
            : t("removeDialog.addressTitle")
        }
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus>
              {t("removeDialog.keep")}
            </Button>
            <Button type="submit" variant="danger" onClick={confirmRemove}>
              {t("removeDialog.confirm")}
            </Button>
          </>
        }
      >
        <p>
          {removing?.kind === "recipient"
            ? t("removeDialog.recipientText")
            : t("removeDialog.addressText")}
        </p>
      </Dialog>
    </div>
  );
}

type AddressValues = { label: string; text: string; landmark: string };

/** Add or edit one address: a name, the address and an optional landmark. The zone is checked when it is used (R201). */
function AddressForm({
  initial,
  onSave,
  onCancel,
}: {
  initial: SavedAddress | null;
  onSave: (values: AddressValues) => Promise<SaveOutcome>;
  onCancel: () => void;
}) {
  const t = useTranslations("addressBook.form");
  const tErrors = useTranslations("apiErrors");
  const message = useErrorMessage();
  const headingId = useId();
  const labelRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLInputElement>(null);
  const [values, setValues] = useState<AddressValues>({
    label: initial?.label ?? "",
    text: initial?.text ?? "",
    landmark: initial?.landmark ?? "",
  });
  const [errors, setErrors] = useState<{ label?: string; text?: string }>({});
  const [failed, setFailed] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const next = {
      label: values.label.trim() === "" ? "required" : undefined,
      text: values.text.trim() === "" ? "required" : undefined,
    };
    setErrors(next);
    setFailed(false);
    setForbidden(false);
    // The first field in error takes the focus.
    if (next.label) return labelRef.current?.focus();
    if (next.text) return textRef.current?.focus();
    setBusy(true);
    const outcome = await onSave(values);
    // "ok" and "gone" close the form (it unmounts); the other answers keep it, filled (R202 spirit).
    if (outcome.status === "ok" || outcome.status === "gone") return;
    // "auth": the page is leaving for sign-in; the form stays as it is and shows nothing new.
    if (outcome.status === "auth") return;
    setBusy(false);
    if (outcome.status === "forbidden") {
      setForbidden(true);
      return;
    }
    if (outcome.status === "invalid") {
      // The server names the inputs: each error goes on its own field (server text is never shown).
      const server = {
        label: outcome.fields.includes("label") ? "required" : undefined,
        text: outcome.fields.includes("text") ? "required" : undefined,
      };
      setErrors(server);
      if (server.label) labelRef.current?.focus();
      else if (server.text) textRef.current?.focus();
      else setFailed(true);
    } else {
      setFailed(true);
    }
  }

  return (
    <form noValidate aria-labelledby={headingId} onSubmit={onSubmit}>
      <Card className="flex flex-col gap-4">
        <h3 id={headingId} className="text-h4">
          {initial ? t("editTitle") : t("addTitle")}
        </h3>
        <Field label={t("label")} hint={t("labelHint")} error={message(errors.label)} required>
          <Input
            ref={labelRef}
            value={values.label}
            onChange={(event) => setValues({ ...values, label: event.target.value })}
            autoFocus
          />
        </Field>
        <Field label={t("text")} error={message(errors.text)} required>
          <Input
            ref={textRef}
            value={values.text}
            autoComplete="street-address"
            onChange={(event) => setValues({ ...values, text: event.target.value })}
          />
        </Field>
        <Field label={t("landmark")}>
          <Input
            value={values.landmark}
            onChange={(event) => setValues({ ...values, landmark: event.target.value })}
          />
        </Field>
        {failed ? <Alert tone="error">{t("network")}</Alert> : null}
        {forbidden ? <Alert tone="error">{tErrors("ACCESS_DENIED")}</Alert> : null}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={busy}>
            {t("save")}
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
        </div>
      </Card>
    </form>
  );
}
