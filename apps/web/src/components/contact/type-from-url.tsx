"use client";

import { useEffect } from "react";
import { useSearchParams } from "next/navigation";

/**
 * Reads ?type= in the browser (so the page stays static) and hands the raw value to the form.
 * It renders nothing: its Suspense boundary holds no field.
 */
export function TypeFromUrl({ onType }: { onType: (type: string) => void }) {
  const type = useSearchParams().get("type");
  useEffect(() => {
    if (type) onType(type);
    // Once per value: a new `onType` on each render must not undo the visitor's own choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type]);
  return null;
}
