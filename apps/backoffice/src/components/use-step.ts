"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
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
  /**
   * Gives up an attempt whose answer was lost. `written`: the list just read shows it, so the same content sent again is a second one, on
   * purpose, and takes a new key. Else it may still be on its way, and the same content keeps its key.
   */
  function giveUp(written: boolean) {
    if (written) keys.current.done();
    setError(null);
    setUnsure(false);
  }
  return { busy, error, setError, unsure, setUnsure, giveUp, run, client };
}

/** `useStepWith` for a creation: when the answer is lost, it says that nothing is confirmed and to send the same again. */
export function useCreateStepWith<T, R extends string>(text: (refusal: R) => string) {
  const lost = useTranslations("backoffice.fleet.errors");
  return useStepWith<T, R>((refusal) =>
    unsureAfter(false, refusal) ? lost("unsure") : text(refusal as R),
  );
}

/**
 * What a creation with no Idempotency-Key says when its answer is lost: it may be saved, look in the list first. A unique value (e-mail,
 * phone, name) stops a second one, but its refusal would read as somebody else's.
 */
export function useUnsureText() {
  return useTranslations("backoffice.hr.failures")("unsure");
}

/**
 * Fields that are disabled during a send lose the focus: after the answer it goes back where it was, or to the button that sends again
 * (`send`, its id) when the fields stay locked.
 */
export function useHeldFocus({ busy, locked }: { busy: boolean; locked: boolean }, send: string) {
  const last = useRef<Element | null>(null);
  const was = useRef<Element | null>(null);
  useEffect(() => {
    last.current = document.activeElement;
    const note = (event: FocusEvent) => {
      last.current = event.target instanceof Element ? event.target : null;
    };
    document.addEventListener("focusin", note);
    return () => document.removeEventListener("focusin", note);
  }, []);
  useLayoutEffect(() => {
    if (!busy) return;
    const at = document.activeElement;
    // Some browsers (Chrome 156) have already dropped the focus of the field that this same draw disabled.
    was.current = at && at !== document.body ? at : last.current;
  }, [busy]);
  useEffect(() => {
    if (busy || !was.current) return;
    const before = was.current;
    was.current = null;
    const at = document.activeElement;
    // A dialog takes the focus that its button lost.
    if (at && at !== document.body && at.tagName !== "DIALOG" && !at.matches(":disabled")) return;
    const to = locked ? document.getElementById(send) : before;
    if (to instanceof HTMLElement && to.isConnected) to.focus();
  }, [busy, locked, send]);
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
