"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { CALL_KEY_LIFE_MS, type CallKey, callKey } from "@fastgo/domain";
import { Button, Dialog, Icon } from "@fastgo/ui";
import { canRetryCall, type CallRefusal } from "@/lib/data/call";
import { ordersPort } from "@/lib/data";
import { getSession } from "@/lib/data/session";

/**
 * SUI-08 (mockup AC13 "Appeler le livreur"): asks for a masked call with the driver of one order, for /compte, /pro and the Android app.
 * The person's own phone rings first; neither number is ever on the screen. `canCall` is the server's word: false leaves nothing here,
 * but a question already open keeps its answer. `onClosed` reads the page again when the server says a call is no longer possible.
 * `icon` is the round button of the Android app's driver row.
 */
export function CallDriver({
  code,
  canCall,
  onClosed,
  icon = false,
}: {
  code: string;
  canCall: boolean;
  onClosed: () => void;
  icon?: boolean;
}) {
  const t = useTranslations("maskedCall");
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<CallRefusal | null>(null);
  const [ringing, setRinging] = useState(false);
  /** The server refused for good: the button goes until the driver is read again with the window closed, then open. */
  const [refused, setRefused] = useState(false);
  const busy = useRef(false);
  /** The key of a request that may be sent again: after a lost answer the same one, so nobody is rung twice (`callKey`). */
  const key = useRef<CallKey | null>(null);

  // A new window (another delivery attempt) starts clean.
  const [seen, setSeen] = useState(canCall);
  if (seen !== canCall) {
    setSeen(canCall);
    if (!canCall) setRefused(false);
    if (!canCall) setRinging(false);
  }
  useEffect(() => {
    if (!canCall) key.current = null;
  }, [canCall]);
  // the news is old after a minute: the phone has rung or it will not
  useEffect(() => {
    if (!ringing) return;
    const timer = setTimeout(() => setRinging(false), CALL_KEY_LIFE_MS);
    return () => clearTimeout(timer);
  }, [ringing]);

  const call = async () => {
    const session = getSession();
    if (busy.current || !session) return;
    busy.current = true;
    setSending(true);
    setError(null);
    key.current = callKey(key.current, Date.now(), () => crypto.randomUUID());
    const result = await ordersPort().callDriver(session, code, key.current.key);
    busy.current = false;
    setSending(false);
    if (result === "ringing") {
      key.current = null;
      setRinging(true);
      setOpen(false);
      return;
    }
    setError(result);
    if (canRetryCall(result)) return;
    key.current = null;
    if (result !== "callUnknown") setRefused(true);
    if (result === "callClosed") onClosed();
  };

  const offered = canCall && !refused;
  if (!offered && !open) return null;
  const final = error !== null && !canRetryCall(error);
  const start = () => {
    setError(null);
    setRinging(false);
    setOpen(true);
  };
  return (
    <>
      {offered ? (
        icon ? (
          <button
            type="button"
            aria-label={t("button")}
            aria-haspopup="dialog"
            onClick={start}
            className="inline-flex size-12 flex-none cursor-pointer items-center justify-center rounded-full bg-fill text-ink"
          >
            <Icon name="phone" />
          </button>
        ) : (
          <Button variant="secondary" aria-haspopup="dialog" onClick={start}>
            <Icon name="phone" />
            {t("button")}
          </Button>
        )
      ) : null}
      {/* always there while the button is, so that the news is announced; last, so no button of the row moves under it */}
      <p
        role="status"
        className="order-last basis-full text-sm font-semibold text-ink empty:sr-only"
      >
        {ringing ? t("ringing") : null}
      </p>
      <Dialog
        open={open}
        locked={sending}
        onClose={() => setOpen(false)}
        title={t("title")}
        actions={
          final ? (
            <Button type="submit" variant="secondary" autoFocus>
              {t("close")}
            </Button>
          ) : (
            <>
              <Button
                type="submit"
                variant="secondary"
                autoFocus
                aria-disabled={sending || undefined}
              >
                {t("cancel")}
              </Button>
              {/* aria-disabled, not disabled: the focus stays on the button. */}
              <Button type="button" aria-disabled={sending || undefined} onClick={call}>
                <Icon name="phone" />
                {sending ? t("sending") : t("confirm")}
              </Button>
            </>
          )
        }
      >
        <p>{t("body")}</p>
        <p className="mt-2">{t("private")}</p>
        {error ? (
          <p role="alert" className="mt-3 font-medium text-danger">
            {t(`error.${error}`)}
          </p>
        ) : null}
      </Dialog>
    </>
  );
}
