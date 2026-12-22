"use client";

import { Suspense, useEffect, useLayoutEffect, useRef } from "react";
import { useSearchParams } from "next/navigation";

type Value = string | null;

/**
 * Reads one query parameter in the browser (so the page stays static) and hands the raw value to
 * the form, once per value. It renders nothing, and only <Reader> is under Suspense: a boundary
 * around the form would replace it, and lose what was typed while the scripts loaded.
 */
export function ParamFromUrl({ name, onValue }: { name: string; onValue: (value: Value) => void }) {
  const given = useRef<Value | undefined>(undefined);
  // Once per value: a new `onValue` on each render must not undo the visitor's own choice.
  const give = (value: Value) => {
    if (given.current === value) return;
    given.current = value;
    onValue(value);
  };
  // <Reader> comes up to a second after the form on a slow phone. The form must not be usable
  // without the value (a sign-in would forget ?next=), so the address is read as the form mounts.
  useLayoutEffect(() => {
    give(new URLSearchParams(window.location.search).get(name));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- on mount only; <Reader> follows changes
  }, []);
  return (
    <Suspense fallback={null}>
      <Reader name={name} onValue={give} />
    </Suspense>
  );
}

function Reader({ name, onValue }: { name: string; onValue: (value: Value) => void }) {
  const value = useSearchParams().get(name);
  useEffect(() => {
    onValue(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `onValue` is new on each render
  }, [value]);
  return null;
}
