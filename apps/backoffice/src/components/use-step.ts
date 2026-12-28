"use client";

import { useEffect, useRef, useState } from "react";
import type { StepAnswerOf } from "@/lib/answers";
import type { ApiClient } from "@/lib/api";
import { createAttemptKeys } from "@/lib/cash";
import { endsAttempt, unsureAfter } from "@/lib/unavailable";
import { useSession } from "./session";

/**
 * Runs a step and shows what came of it: a refusal says why in the person's language (`text`), never with the server's text. A cut, a
 * 503 or a 403 keeps the key (the retry replays the first answer, R202); an answer that ends the attempt (`endsAttempt`) takes a new key next time.
 * `unsure`: an earlier send may have written. A form whose second send would write twice locks its values while `busy` or `unsure`
 * (`readOnly` while busy: a disabled field loses the focus of the person who pressed Enter in it).
 */
export function useStepWith<T, R extends string>(text: (refusal: R | "unavailable") => string) {
  const { client, reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unsure, setUnsure] = useState(false);
  const keys = useRef(createAttemptKeys());
  /** Resolves with the item on success, `null` otherwise (the error is then set, and `onRefused` hears a refusal). */
  async function run(
    fingerprint: string,
    send: (client: ApiClient, key: string) => Promise<StepAnswerOf<T, R>>,
    onRefused?: (refusal: R) => void,
  ): Promise<T | null> {
    setBusy(true);
    setError(null);
    const answer = await send(client, keys.current.forAttempt(fingerprint));
    setBusy(false);
    if (answer.status === "ok") {
      setUnsure(false);
      keys.current.done();
      return answer.item;
    }
    if (answer.status === "unauthorized") reload();
    else if (answer.status === "refused") {
      if (endsAttempt(answer.refusal)) keys.current.done();
      setUnsure((before) => unsureAfter(before, answer.refusal));
      setError(text(answer.refusal));
      onRefused?.(answer.refusal);
    } else {
      setUnsure(true);
      setError(text("unavailable"));
    }
    return null;
  }
  return { busy, error, setError, unsure, setUnsure, run, client };
}

/** For a form: its submit button, which sends again, takes the focus that a field lost when `unsure` disabled it. */
export function useSendAgainFocus({ busy, unsure }: { busy: boolean; unsure: boolean }) {
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!unsure || busy) return;
    const at = document.activeElement;
    if (at === null || at === document.body || at.matches(":disabled"))
      form.current?.querySelector<HTMLElement>("[type=submit]")?.focus();
  }, [busy, unsure]);
  return form;
}
