import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { CALL_KEY_LIFE_MS, type CallKey, callKey } from "@fastgo/domain";
import { Button, Dialog, Icon } from "@fastgo/ui";
import { useMissions } from "@/components/missions-provider";
import { callPort, type CallRefusal, type Mission } from "@/lib/data";
import { useOnline } from "@/lib/use-online";

/** The same request may be sent again, with its key: nothing says a call was placed. */
const canRetry = (result: CallRefusal) =>
  result === "failed" || result === "tooMany" || result === "callNotStarted";

/**
 * SUI-08 (AL06 and AL09 "Appeler"): a masked call to the person at the stop, the sender on a pickup, the recipient on a delivery.
 * The driver's own phone rings first; no number is on the screen. Nothing shows when the server offers no call. It needs a
 * network and is never queued.
 */
export function CallButton({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.call");
  const online = useOnline();
  const { refresh } = useMissions();
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<CallRefusal | null>(null);
  const [ringing, setRinging] = useState(false);
  /** The server refused for good: the button goes with this screen. */
  const [refused, setRefused] = useState(false);
  const busy = useRef(false);
  /** After a lost answer the same key is sent again, so nobody is rung twice (`callKey`). */
  const key = useRef<CallKey | null>(null);
  // the news is old after a minute: the phone has rung or it will not
  useEffect(() => {
    if (!ringing) return;
    const timer = setTimeout(() => setRinging(false), CALL_KEY_LIFE_MS);
    return () => clearTimeout(timer);
  }, [ringing]);

  const offered =
    mission.canCall && !refused && (mission.status === "accepted" || mission.status === "arrived");
  if (!offered && !open) return null;

  const call = async () => {
    if (busy.current || !navigator.onLine) return;
    busy.current = true;
    setSending(true);
    setError(null);
    key.current = callKey(key.current, Date.now(), () => crypto.randomUUID());
    const result = await callPort().call(mission.id, key.current.key);
    busy.current = false;
    setSending(false);
    if (result === "ringing") {
      key.current = null;
      setRinging(true);
      setOpen(false);
      return;
    }
    setError(result);
    if (canRetry(result)) return;
    key.current = null;
    if (result !== "callUnknown") setRefused(true);
    if (result === "callClosed") void refresh();
  };

  const title = mission.kind === "pickup" ? t("senderTitle") : t("recipientTitle");
  const final = error !== null && !canRetry(error);
  return (
    <div className="flex flex-col gap-2">
      {offered ? (
        <>
          <Button
            variant="secondary"
            size="lg"
            fullWidth
            disabled={!online}
            aria-haspopup="dialog"
            aria-describedby={online ? undefined : "call-offline"}
            onClick={() => {
              setError(null);
              setRinging(false);
              setOpen(true);
            }}
          >
            <Icon name="phone" />
            {t("button")}
          </Button>
          {online ? null : (
            <p id="call-offline" className="text-sm text-muted">
              {t("offline")}
            </p>
          )}
        </>
      ) : null}
      <p role="status" className="text-sm font-semibold text-ink empty:sr-only">
        {ringing && online ? t("ringing") : null}
      </p>
      <Dialog
        open={open}
        locked={sending}
        onClose={() => setOpen(false)}
        title={title}
        actions={
          // full width, one under the other: two large buttons do not fit side by side at 360 px
          // the first button of the dialog takes the focus when it opens: the safe one
          <div className="flex w-full flex-col-reverse gap-3">
            {final ? (
              <Button type="submit" size="lg" fullWidth variant="secondary">
                {t("close")}
              </Button>
            ) : (
              <>
                <Button
                  type="submit"
                  size="lg"
                  fullWidth
                  variant="secondary"
                  aria-disabled={sending || undefined}
                >
                  {t("cancel")}
                </Button>
                <Button
                  type="button"
                  size="lg"
                  fullWidth
                  aria-disabled={sending || !online || undefined}
                  onClick={call}
                >
                  <Icon name="phone" />
                  {sending ? t("sending") : t("confirm")}
                </Button>
              </>
            )}
          </div>
        }
      >
        <p>{t("body")}</p>
        <p className="mt-2">{t("private")}</p>
        {error ? (
          <p role="alert" className="mt-3 font-medium text-danger">
            {t(`error.${error}`)}
          </p>
        ) : !online ? (
          <p className="mt-3 font-medium text-ink">{t("offline")}</p>
        ) : null}
      </Dialog>
    </div>
  );
}
