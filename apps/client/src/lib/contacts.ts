import { Capacitor, registerPlugin } from "@capacitor/core";

/** APP-03: one contact picked from the phone for the recipient. No permission is asked (R902). */

type Contact = { name: string; phone: string };
/** Null: the person cancelled. A rejection: nothing could be read. */
type Pick = () => Promise<Contact | null>;

/** `android/app/src/main/java/tn/gofast/client/ContactPickerPlugin.java`. */
type ContactPickerPlugin = {
  pick(): Promise<{ cancelled: true } | { cancelled?: false; name: string; phone: string }>;
};

/** The browsers' Contact Picker API, not in TypeScript's DOM types. */
type BrowserContacts = {
  select(properties: ("name" | "tel")[]): Promise<{ name?: string[]; tel?: string[] }[]>;
};

const ContactPicker = registerPlugin<ContactPickerPlugin>("ContactPicker");

async function pickNative(): Promise<Contact | null> {
  const picked = await ContactPicker.pick();
  return picked.cancelled ? null : { name: picked.name, phone: picked.phone };
}

async function pickInBrowser(contacts: BrowserContacts): Promise<Contact | null> {
  const [picked] = await contacts.select(["name", "tel"]);
  if (!picked) return null;
  const phone = picked.tel?.find(Boolean);
  // Without a number the typed one must not be emptied.
  if (!phone) throw new Error("the contact has no phone number");
  return { name: picked.name?.find(Boolean) ?? "", phone };
}

/** The picker of this device, or null: no button. */
export function contactPicker(): Pick | null {
  if (Capacitor.isNativePlatform()) return pickNative;
  const contacts = (navigator as Navigator & { contacts?: BrowserContacts }).contacts;
  return typeof contacts?.select === "function" ? () => pickInBrowser(contacts) : null;
}
