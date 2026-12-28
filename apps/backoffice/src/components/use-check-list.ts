"use client";

import { useEffect, useState } from "react";

/**
 * R202: a creation was closed after a lost answer, so the person has to look in the list before creating again. `check` reads the whole list
 * in sight (a filter could hide the item); `held` is true until it is read: no new form opens on a list that could not be.
 * `clear` empties the filters when there are any, `onHeld` tells a parent that holds the button.
 */
export function useCheckList({
  read,
  reload,
  clear,
  onHeld,
}: {
  /** The list on screen has been read. */
  read: boolean;
  reload: () => void;
  clear?: () => void;
  onHeld?: (held: boolean) => void;
}) {
  const [checking, setChecking] = useState(false);
  const held = checking && !read;
  if (checking && read) setChecking(false);
  useEffect(() => {
    if (!held) return;
    onHeld?.(true);
    return () => onHeld?.(false);
  }, [held, onHeld]);
  /** `show` in place of `clear`, when the item is in one view of the list only. */
  const check = (show = clear) => {
    setChecking(true);
    show?.();
    reload();
  };
  return { held, check };
}
