import type { Locale } from "@fastgo/i18n";
import { normalizePhone, type Pin } from "@fastgo/domain";
import { isClosedSession } from "./accounts";
import { readTable, removeRow, writeRow } from "./mock-db";
import type { Session } from "./session";

/**
 * The address book of an account (CMD-02, C08): `addresses` and `recipients` of the cahier. Every
 * reader and writer is scoped by `session.accountId`: another account's row answers like a missing
 * one. The text and the optional map pin are kept, never a zone: a saved address is checked again when it is used (R201).
 * There is no limit on saved items (H8).
 */
export const ADDRESSES = "fg.mock.addresses";
export const RECIPIENTS = "fg.mock.recipients";

export type SavedAddress = {
  id: string;
  label: string;
  text: string;
  landmark: string;
  /** CMD-02: the map pin kept with the address. */
  pin: Pin | null;
  /** CMD-02: the délégation kept with the address (API). */
  zoneId?: string | null;
};
export type SavedRecipient = {
  id: string;
  name: string;
  /** +216XXXXXXXX. Masked by the pages that list it. */
  phone: string;
  address: string;
  landmark: string;
  /** R903: the language of the SMS and the link this recipient gets. */
  locale: Locale;
  pin: Pin | null;
  zoneId?: string | null;
};

type AddressRow = SavedAddress & { accountId: string };
type RecipientRow = SavedRecipient & { accountId: string };

// Rows written before pins were kept have none.
const strip = <T extends { accountId: string; pin: Pin | null }>({
  accountId: _account,
  ...rest
}: T) => ({ ...rest, pin: rest.pin ?? null });

/** As the api: an omitted pin stays only while the address text is the same. */
export const nextPin = (pin: Pin | null | undefined, stored: Pin | null, sameText: boolean) =>
  pin !== undefined ? pin : sameText ? (stored ?? null) : null;

type NewAddress = Omit<SavedAddress, "id" | "pin"> & { pin?: Pin | null };

export function listAddresses(session: Session): SavedAddress[] {
  return Object.values(readTable<AddressRow>(ADDRESSES))
    .filter((row) => row.accountId === session.accountId)
    .map(strip);
}

export type SaveAddressResult = { status: "saved"; address: SavedAddress } | { status: "notFound" };

export function saveAddress(session: Session, input: NewAddress): SaveAddressResult {
  // R105: a closed account writes nothing. Every writer of this file starts with this check.
  if (isClosedSession(session)) return { status: "notFound" };
  const row: AddressRow = {
    id: `adr-${crypto.randomUUID()}`,
    accountId: session.accountId,
    label: input.label.trim(),
    text: input.text.trim(),
    landmark: input.landmark.trim(),
    pin: input.pin ?? null,
  };
  writeRow(ADDRESSES, row.id, row);
  return { status: "saved", address: strip(row) };
}

export type BookResult = { status: "ok" } | { status: "notFound" };

export function updateAddress(
  session: Session,
  id: string,
  patch: Partial<NewAddress>,
): BookResult {
  // R105: a closed account writes nothing. Every writer of this file starts with this check.
  if (isClosedSession(session)) return { status: "notFound" };
  const row = readTable<AddressRow>(ADDRESSES)[id];
  if (!row || row.accountId !== session.accountId) return { status: "notFound" };
  writeRow<AddressRow>(ADDRESSES, id, {
    ...row,
    label: patch.label?.trim() ?? row.label,
    text: patch.text?.trim() ?? row.text,
    landmark: patch.landmark?.trim() ?? row.landmark,
    pin: nextPin(patch.pin, row.pin, (patch.text?.trim() ?? row.text) === row.text),
  });
  return { status: "ok" };
}

export function removeAddress(session: Session, id: string): BookResult {
  // R105: a closed account writes nothing. Every writer of this file starts with this check.
  if (isClosedSession(session)) return { status: "notFound" };
  const row = readTable<AddressRow>(ADDRESSES)[id];
  if (!row || row.accountId !== session.accountId) return { status: "notFound" };
  removeRow(ADDRESSES, id);
  return { status: "ok" };
}

export function savedRecipients(session: Session): SavedRecipient[] {
  return Object.values(readTable<RecipientRow>(RECIPIENTS))
    .filter((row) => row.accountId === session.accountId)
    .map(strip);
}

/** One recipient per phone and account (the same phone in another format is the same person). */
export function saveRecipient(
  session: Session,
  input: Omit<SavedRecipient, "id" | "pin"> & { pin?: Pin | null },
):
  | { status: "saved"; recipient: SavedRecipient }
  | { status: "invalidPhone" }
  | { status: "notFound" } {
  // R105: a closed account writes nothing. Every writer of this file starts with this check.
  if (isClosedSession(session)) return { status: "notFound" };
  const phone = normalizePhone(input.phone);
  if (!phone) return { status: "invalidPhone" };
  const existing = Object.values(readTable<RecipientRow>(RECIPIENTS)).find(
    (row) => row.accountId === session.accountId && row.phone === phone,
  );
  const row: RecipientRow = {
    id: existing?.id ?? `rcp-${crypto.randomUUID()}`,
    accountId: session.accountId,
    name: input.name.trim(),
    phone,
    address: input.address.trim(),
    landmark: input.landmark.trim(),
    locale: input.locale,
    pin: nextPin(input.pin, existing?.pin ?? null, existing?.address === input.address.trim()),
  };
  writeRow(RECIPIENTS, row.id, row);
  return { status: "saved", recipient: strip(row) };
}

export type RecipientWrite =
  | { status: "ok"; recipient: SavedRecipient }
  | { status: "invalid"; fields: string[] }
  | { status: "notFound" };

type RecipientFields = Omit<SavedRecipient, "id" | "locale" | "pin"> & {
  locale?: Locale;
  pin?: Pin | null;
};

/** The inputs the book screen refuses, as the api names them (name, phone, address). */
function recipientProblems(input: RecipientFields): string[] {
  const fields: string[] = [];
  if (!input.name.trim()) fields.push("name");
  if (!normalizePhone(input.phone)) fields.push("phone");
  if (!input.address.trim()) fields.push("address");
  return fields;
}

/**
 * The book screen's create: like the api, NO dedup (two entries with one phone are two rows). The
 * order-flow save (`saveRecipient`, used by orders.ts) keeps its one-per-phone rule.
 */
export function addRecipient(session: Session, input: RecipientFields): RecipientWrite {
  if (isClosedSession(session)) return { status: "notFound" };
  const invalid = recipientProblems(input);
  if (invalid.length > 0) return { status: "invalid", fields: invalid };
  const row: RecipientRow = {
    id: `rcp-${crypto.randomUUID()}`,
    accountId: session.accountId,
    name: input.name.trim(),
    phone: normalizePhone(input.phone) as string,
    address: input.address.trim(),
    landmark: input.landmark.trim(),
    locale: input.locale ?? "fr",
    pin: input.pin ?? null,
  };
  writeRow(RECIPIENTS, row.id, row);
  return { status: "ok", recipient: strip(row) };
}

/** Replaces the text fields; an omitted `locale` keeps the stored language (as the api does). */
export function editRecipient(
  session: Session,
  id: string,
  input: RecipientFields,
): RecipientWrite {
  if (isClosedSession(session)) return { status: "notFound" };
  const row = readTable<RecipientRow>(RECIPIENTS)[id];
  if (!row || row.accountId !== session.accountId) return { status: "notFound" };
  const invalid = recipientProblems(input);
  if (invalid.length > 0) return { status: "invalid", fields: invalid };
  const next: RecipientRow = {
    ...row,
    name: input.name.trim(),
    phone: normalizePhone(input.phone) as string,
    address: input.address.trim(),
    landmark: input.landmark.trim(),
    locale: input.locale ?? row.locale,
    pin: nextPin(input.pin, row.pin, input.address.trim() === row.address),
  };
  writeRow(RECIPIENTS, id, next);
  return { status: "ok", recipient: strip(next) };
}

export function removeRecipient(session: Session, id: string): BookResult {
  // R105: a closed account writes nothing. Every writer of this file starts with this check.
  if (isClosedSession(session)) return { status: "notFound" };
  const row = readTable<RecipientRow>(RECIPIENTS)[id];
  if (!row || row.accountId !== session.accountId) return { status: "notFound" };
  removeRow(RECIPIENTS, id);
  return { status: "ok" };
}

/**
 * The address book emptied for an account, as the table contents to write (closing, R105). Returns
 * the two tables without that account's rows, so the caller writes them with its other changes.
 */
export function addressBookWithout(accountId: string): [string, unknown][] {
  const keep = <T extends { accountId: string }>(table: Record<string, T>) =>
    Object.fromEntries(Object.entries(table).filter(([, row]) => row.accountId !== accountId));
  return [
    [ADDRESSES, keep(readTable<AddressRow>(ADDRESSES))],
    [RECIPIENTS, keep(readTable<RecipientRow>(RECIPIENTS))],
  ];
}
