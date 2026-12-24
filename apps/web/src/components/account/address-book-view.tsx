"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, cn, Dialog, Icon, Ltr, type IconName } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { AuthRequiredError } from "@/lib/api/errors";
import { leaveForSignInOnce } from "@/lib/api/unauthorized";
import type { SavedAddress, SavedRecipient } from "@/lib/data/address-book";
import { addressBookPort } from "@/lib/data";
import type { BookResult } from "@/lib/data/ports";
import type { Session } from "@/lib/data/session";
import { maskPhone } from "@fastgo/domain";
import { seedFromSavedRecipient } from "@/lib/order/saved";
import { AddressForm, type AddressValues, type SaveOutcome } from "./address-form";
import { useStillHere } from "./app-frame";
import { useLoader } from "./use-loader";

type BookData = { addresses: SavedAddress[]; recipients: SavedRecipient[] };

/**
 * C08 (ESP-02, CMD-02): the saved addresses and the saved recipients of the account. One loading
 * state for both lists; if either call fails the whole screen shows the error (RV-28). The lists are
 * never copied into component state: every change reloads them from the port (R902).
 */
export function AddressBookView({
  look = "cards",
  onForm,
}: {
  /** "rows": the app's screen (AC20), where the open form stands alone. */
  look?: "cards" | "rows";
  /** Told how to close the open form, null when none: the app's Back uses it. */
  onForm?: (close: (() => void) | null) => void;
}) {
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
      <p aria-busy="true" className={cn("text-muted", look === "rows" && "p-4")}>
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
  return (
    <Book
      session={state.data.session}
      book={state.data.book}
      reload={reload}
      look={look}
      onForm={onForm}
    />
  );
}

type Removing = { kind: "address" | "recipient"; id: string } | null;

/** A 401 was answered by the redirect to sign-in: nothing else is shown while the page changes. */
type Redirecting = { status: "auth" };

function Book({
  session,
  book,
  reload,
  look,
  onForm,
}: {
  session: Session;
  book: BookData;
  reload: () => void;
  look: "cards" | "rows";
  onForm: ((close: (() => void) | null) => void) | undefined;
}) {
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
  const stillHere = useStillHere();
  const rows = look === "rows";
  const focusAdd = () => {
    const focus = () => document.getElementById("address-add")?.focus();
    // In the rows look the button comes back only once the form is gone.
    if (rows) setTimeout(focus);
    else focus();
  };
  useEffect(() => {
    if (!editing) return;
    onForm?.(() => {
      setEditing(null);
      setTimeout(() => document.getElementById("address-add")?.focus());
    });
    return () => onForm?.(null);
  }, [editing, onForm]);

  /** 401 sends the person to sign-in (and says so: no message); a 5xx or a cut is null (the form stays filled). */
  async function run<T>(
    call: () => Promise<BookResult<T>>,
  ): Promise<BookResult<T> | Redirecting | null> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof AuthRequiredError) {
        // The guard already leaves for sign-in when the session is gone: never a second redirect.
        leaveForSignInOnce(locale, window.location.pathname);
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
    // Gone or another account: the form is not told anything, and nothing moves.
    if (!stillHere(session.accountId)) return { status: "auth" };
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
    if (result?.status === "auth" || !stillHere(session.accountId)) return;
    // N1: a 404 means it is already gone, which is what the person wanted: not a red error.
    if (result?.status === "ok" || result?.status === "notFound") {
      setProblem(null);
      setNotice(result.status === "notFound" ? t("gone") : null);
      reload();
      // The removed card is gone: the focus goes back to the page's heading, not to nothing.
      (
        document.getElementById("address-book-title") ?? document.getElementById("address-add")
      )?.focus();
    } else {
      setNotice(null);
      setProblem(result?.status === "forbidden" ? tErrors("ACCESS_DENIED") : t("removeFailed"));
    }
  };

  const sendTo = (recipient: SavedRecipient) =>
    void seedFromSavedRecipient(recipient).then(() => {
      if (stillHere(session.accountId)) router.push("/commander");
    });
  const startNew = () => {
    setNotice(null);
    setEditing("new");
  };
  const form = editing ? (
    <AddressForm
      namespace="addressBook.form"
      key={editing}
      initial={addresses.find((a) => a.id === editing) ?? null}
      onCancel={() => {
        setEditing(null);
        focusAdd();
      }}
      onSave={save}
    />
  ) : null;
  const removeDialog = (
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
  );

  if (rows) {
    return (
      <div className="flex flex-1 flex-col">
        <p role="status" className="px-4 text-sm font-medium text-success not-empty:py-2">
          {notice}
        </p>
        {problem ? (
          <div className="px-4 py-2">
            <Alert tone="error">{problem}</Alert>
          </div>
        ) : null}
        {form ? (
          <div className="p-4">{form}</div>
        ) : (
          <>
            <RowSection id="addresses-title" title={t("addresses.title")}>
              {addresses.length === 0 ? <EmptyRow>{t("addresses.empty")}</EmptyRow> : null}
              {addresses.map((address) => (
                <Row key={address.id} icon="pin" title={address.label} text={address.text}>
                  <RowButton
                    icon="edit"
                    label={t("addresses.editLabel", { label: address.label })}
                    onClick={() => {
                      setNotice(null);
                      setEditing(address.id);
                    }}
                  />
                  <RowButton
                    icon="x"
                    label={t("addresses.removeLabel", { label: address.label })}
                    onClick={() => setRemoving({ kind: "address", id: address.id })}
                  />
                </Row>
              ))}
            </RowSection>
            <RowSection id="recipients-title" title={t("recipients.title")}>
              {recipients.length === 0 ? <EmptyRow>{t("recipients.empty")}</EmptyRow> : null}
              {recipients.map((recipient) => (
                <Row
                  key={recipient.id}
                  icon="user"
                  title={recipient.name}
                  text={recipient.address}
                  phone={maskPhone(recipient.phone)}
                >
                  <RowButton
                    icon="box"
                    label={t("recipients.sendToLabel", { name: recipient.name })}
                    onClick={() => sendTo(recipient)}
                  />
                  <RowButton
                    icon="x"
                    label={t("recipients.removeLabel", { name: recipient.name })}
                    onClick={() => setRemoving({ kind: "recipient", id: recipient.id })}
                  />
                </Row>
              ))}
            </RowSection>
            {/* Sticky, not fixed: at the end of the list it stands below the last row. */}
            <div className="pointer-events-none sticky bottom-0 mt-auto flex justify-end px-4 pt-3 pb-[calc(1rem+var(--inset-bottom))]">
              <Button id="address-add" size="lg" className="pointer-events-auto" onClick={startNew}>
                <Icon name="plus" />
                {t("addresses.add")}
              </Button>
            </div>
          </>
        )}
        {removeDialog}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="addresses-title" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="addresses-title" className="text-lead font-semibold">
            {t("addresses.title")}
          </h2>
          <Button id="address-add" onClick={startNew}>
            <Icon name="plus" />
            {t("addresses.add")}
          </Button>
        </div>
        <p role="status" className="text-sm font-medium text-success">
          {notice}
        </p>
        {problem ? <Alert tone="error">{problem}</Alert> : null}
        {form}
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
                      onClick={() => sendTo(recipient)}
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

      {removeDialog}
    </div>
  );
}

function RowSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id}>
      <h2 id={id} className="px-4 py-2 text-xs font-semibold text-muted">
        {title}
      </h2>
      <ul className="flex flex-col bg-surface">{children}</ul>
    </section>
  );
}

const EmptyRow = ({ children }: { children: ReactNode }) => (
  <li className="border-b border-line p-4 text-sm text-muted">{children}</li>
);

function Row({
  icon,
  title,
  text,
  phone,
  children,
}: {
  icon: IconName;
  title: string;
  text: string;
  phone?: string;
  children: ReactNode;
}) {
  return (
    <li className="flex min-h-16 items-center gap-3 border-b border-line py-2 ps-4 pe-2">
      <span className="flex size-10 flex-none items-center justify-center rounded-full bg-fill-subtle">
        <Icon name={icon} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col break-words">
        {/* In a span, so the line starts with the screen even when the words are Latin. */}
        <span className="text-sm font-semibold">
          <bdi>{title}</bdi>
        </span>
        <span className="text-xs text-muted">
          <bdi>{text}</bdi>
        </span>
        {phone ? <Ltr className="self-start text-xs text-muted">{phone}</Ltr> : null}
      </span>
      <span className="flex flex-none">{children}</span>
    </li>
  );
}

const RowButton = ({
  icon,
  label,
  onClick,
}: {
  icon: IconName;
  label: string;
  onClick: () => void;
}) => (
  <button
    type="button"
    aria-label={label}
    onClick={onClick}
    className="inline-flex size-12 cursor-pointer items-center justify-center rounded-full text-muted"
  >
    <Icon name={icon} />
  </button>
);
