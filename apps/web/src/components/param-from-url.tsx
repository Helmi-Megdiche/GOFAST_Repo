"use client";

import { Suspense, useEffect } from "react";
import { useSearchParams } from "next/navigation";

type Props = { name: string; onValue: (value: string | null) => void };

/**
 * Reads one query parameter in the browser (so the page stays static) and hands the raw value to
 * the form, once per value. It renders nothing, and only this reader is under Suspense: a boundary
 * around the form would replace it, and lose what was typed while the scripts loaded.
 */
export function ParamFromUrl(props: Props) {
  return (
    <Suspense fallback={null}>
      <Reader {...props} />
    </Suspense>
  );
}

function Reader({ name, onValue }: Props) {
  const value = useSearchParams().get(name);
  useEffect(() => {
    onValue(value);
    // Once per value: a new `onValue` on each render must not undo the visitor's own choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return null;
}
