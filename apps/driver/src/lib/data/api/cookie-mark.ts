import { readItem, removeItem, writeItem } from "../../storage";

const KEY = "fg.driver.offlineMark";

/**
 * ZC2: a random mark of the sign-in of this browser. The session cookie is httpOnly, so the offline copy is bound to this instead. It is
 * not a credential. Without it the copy opens nothing: a wipe removes it first, at once and for every window, even when IndexedDB fails.
 */
export const cookieMark = {
  current: (): string | null => readItem(KEY),
  renew(): string {
    const mark = crypto.randomUUID();
    // A mark that could not be kept matches nothing at the next launch.
    if (!writeItem(KEY, mark)) removeItem(KEY);
    return mark;
  },
  remove: (): void => removeItem(KEY),
};
