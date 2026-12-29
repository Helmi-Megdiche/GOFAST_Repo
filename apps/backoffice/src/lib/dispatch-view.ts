// Which layout of A06 this device shows: the present one, or the three columns a dispatcher may try (BO-06).

export type DispatchView = "present" | "columns";
export const VIEW_KEY = "fg.backoffice.dispatchView";

type Store = Pick<Storage, "getItem" | "setItem">;

/** The stored choice. Anything else, and a storage that cannot be read (it may throw on access), is the present view. */
export function readView(store: () => Store): DispatchView {
  try {
    return store().getItem(VIEW_KEY) === "columns" ? "columns" : "present";
  } catch {
    return "present";
  }
}

export function writeView(store: () => Store, view: DispatchView): void {
  try {
    store().setItem(VIEW_KEY, view);
  } catch {
    // The choice holds for this page only.
  }
}
