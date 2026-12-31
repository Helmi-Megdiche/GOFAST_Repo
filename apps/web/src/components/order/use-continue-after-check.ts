"use client";

import { useEffect, useState, type FormEvent } from "react";

/**
 * "Continuer" pressed while the zone check of the address is still on its way (CMD-02): the step
 * waits, then submits by itself. A check that fails or refuses leaves the form's own error.
 */
export function useContinueAfterCheck(submit: (event?: FormEvent) => unknown) {
  const [checking, setChecking] = useState(false);
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!waiting || checking) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the answer has arrived
    setWaiting(false);
    void submit();
    // `submit` is made again on each render: only the answer counts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, checking]);
  return {
    waiting,
    onChecking: setChecking,
    onSubmit: (event: FormEvent) => {
      if (!checking) {
        void submit(event);
        return;
      }
      event.preventDefault();
      setWaiting(true);
    },
  };
}
