"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Field, Select } from "@fastgo/ui";
import type { SavedAddress, SavedRecipient } from "@/lib/data/address-book";
import { addressBookPort, profilePort } from "@/lib/data";
import { getSession } from "@/lib/data/session";

/**
 * "Adresse enregistrée" / "Destinataire enregistré" on W11 and W12 (CMD-02): fills the step from the
 * signed-in account's address book. It renders nothing when nobody is signed in, the book has no
 * such item, or the book cannot be read (the pickers are a shortcut: the form still works by hand).
 * Only mounted once the draft is read in the browser. The rows live in this component's state only
 * (R902): the draft gets a text copy, never the book id (RV-24).
 */
function SavedSelect<T extends { id: string }>({
  label,
  items,
  describe,
  onPick,
}: {
  label: string;
  items: T[];
  describe: (item: T) => string;
  onPick: (item: T) => void;
}) {
  const t = useTranslations("order.saved");
  if (items.length === 0) return null;
  return (
    <Field label={label}>
      <Select
        value=""
        onChange={(event) => {
          const item = items.find((candidate) => candidate.id === event.target.value);
          if (item) onPick(item);
        }}
      >
        <option value="">{t("placeholder")}</option>
        {items.map((item) => (
          <option key={item.id} value={item.id}>
            {describe(item)}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** Reads the book once on mount. A screen without the route, no session or a failed call gives no rows. */
function useBook() {
  const [book, setBook] = useState<{ addresses: SavedAddress[]; recipients: SavedRecipient[] }>({
    addresses: [],
    recipients: [],
  });
  useEffect(() => {
    // No route for the book on this adapter: nothing to pick, never mock rows (RV-28).
    if (!profilePort().addressBookAvailable) return;
    const session = getSession();
    if (!session) return;
    let cancelled = false;
    addressBookPort()
      .list(session)
      .then((next) => {
        if (!cancelled) setBook(next);
      })
      .catch(() => {
        // Silent: the person can still type the address.
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return book;
}

export function SavedAddressPicker({ onPick }: { onPick: (address: SavedAddress) => void }) {
  const t = useTranslations("order.saved");
  const { addresses } = useBook();
  return (
    <SavedSelect
      label={t("addressLabel")}
      items={addresses}
      describe={(address) => address.label}
      onPick={onPick}
    />
  );
}

export function SavedRecipientPicker({ onPick }: { onPick: (recipient: SavedRecipient) => void }) {
  const t = useTranslations("order.saved");
  const { recipients } = useBook();
  return (
    <SavedSelect
      label={t("recipientLabel")}
      items={recipients}
      describe={(recipient) => recipient.name}
      onPick={onPick}
    />
  );
}
