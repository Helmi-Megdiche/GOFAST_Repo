"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Field, Input, Ltr, Select } from "@fastgo/ui";
import { CODE_LENGTH, formatPhone, toLatinDigits } from "@fastgo/domain";
import {
  findCustomer,
  sendCallerCode,
  verifyCallerCode,
  type CustomerAnswer,
} from "@/lib/phone-order";
import { DateTime } from "../format";
import { useSession } from "../session";

type Found = Extract<CustomerAnswer, { status: "found" }>;
type Notice =
  | { kind: "required" | "expired" | "phoneTaken" | "forbidden" | "unavailable" }
  | { kind: "wrong"; left: number }
  /** `day`: the wait is so long (#732) that the hour alone could be today's or tomorrow's. */
  | { kind: "limited"; until: number; day: boolean };

/**
 * QH1 (BO-04, R102): the caller has no verified account. An SMS code goes to their phone, they read it to the agent, and the API finds or
 * makes the account. The screen unmounts this panel when the phone changes or a new search starts: a late answer is then dropped.
 */
const limited = (seconds: number): Notice => ({
  kind: "limited",
  until: Date.now() + seconds * 1000,
  day: seconds >= 2 * 3600,
});

export function CallerCode({
  phone,
  onFound,
  onAlreadyVerified,
}: {
  /** E.164. */
  phone: string;
  onFound: (answer: Found) => Promise<void>;
  onAlreadyVerified: () => void;
}) {
  const t = useTranslations("backoffice.orders.phoneOrder.customer.code");
  const errors = useTranslations("backoffice.orders.phoneOrder.errors");
  const recipient = useTranslations("order.recipient");
  const { client, reload: reloadSession } = useSession();
  const [locale, setLocale] = useState<"fr" | "ar" | "en">("fr");
  const [busy, setBusy] = useState<"sending" | "checking" | null>(null);
  // A second press before the next render must not send twice.
  const waiting = useRef(false);
  const [code, setCode] = useState("");
  // The code field shows once an SMS may have left.
  const [asked, setAsked] = useState(false);
  const [resendAt, setResendAt] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [notice, setNotice] = useState<Notice | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [focus, setFocus] = useState(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (focus > 0) input.current?.focus();
  }, [focus]);
  useEffect(() => {
    if (resendAt === null) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(0, Date.parse(resendAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [resendAt]);
  const tooSoon = resendAt !== null && Date.parse(resendAt) > now;

  const release = () => {
    waiting.current = false;
    setBusy(null);
  };

  const send = async () => {
    if (waiting.current || tooSoon) return;
    waiting.current = true;
    setBusy("sending");
    setNotice(null);
    const answer = await sendCallerCode(client, phone, locale);
    if (!alive.current) return;
    release();
    switch (answer.status) {
      case "sent":
        setCode("");
        setAsked(true);
        setResendAt(answer.resendAt);
        setNow(Date.now());
        return setFocus((n) => n + 1);
      case "unauthorized":
        return void reloadSession();
      case "phoneVerified":
        return onAlreadyVerified();
      case "limited":
        // An earlier SMS may still be valid (the phone was typed again): its code can be entered.
        setAsked(true);
        setNotice(limited(answer.seconds));
        return setFocus((n) => n + 1);
      case "unavailable":
        // The answer is lost: the SMS may have left.
        setAsked(true);
        setResendAt(null);
        setNotice({ kind: "unavailable" });
        return setFocus((n) => n + 1);
      default:
        return setNotice({ kind: answer.status });
    }
  };

  const verify = async (event: FormEvent) => {
    event.preventDefault();
    if (waiting.current || !asked) return;
    if (code.length !== CODE_LENGTH) {
      setNotice({ kind: "required" });
      return setFocus((n) => n + 1);
    }
    waiting.current = true;
    setBusy("checking");
    setNotice(null);
    let answer = await verifyCallerCode(client, phone, locale, code);
    // The answer is lost but the account may be there: one lookup says so.
    if (answer.status === "unavailable" && alive.current) {
      const look = await findCustomer(client, phone);
      if (look.status === "unauthorized") answer = { status: "unauthorized" };
      else if (look.status === "found" && look.customer.phoneVerified) answer = look;
    }
    if (!alive.current) return;
    if (answer.status === "found") {
      // Stays busy: the panel goes once the screen has the account.
      return onFound(answer);
    }
    release();
    if (answer.status === "unauthorized") return void reloadSession();
    if (answer.status === "wrong") {
      setNotice({ kind: "wrong", left: answer.attemptsLeft });
      return setFocus((n) => n + 1);
    }
    if (answer.status === "limited") return setNotice(limited(answer.seconds));
    setNotice({ kind: answer.status });
  };

  const fieldError =
    notice?.kind === "required"
      ? t("required")
      : notice?.kind === "wrong"
        ? t("wrong", { left: notice.left })
        : notice?.kind === "expired"
          ? t("expired")
          : undefined;

  // Before the first SMS this is the panel; after it, it goes under the code, the thing to do now.
  const sendRow = (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t("language")} className="min-w-40">
          <Select value={locale} onChange={(e) => setLocale(e.target.value as typeof locale)}>
            {(["fr", "ar", "en"] as const).map((value) => (
              <option key={value} value={value}>
                {recipient(`languages.${value}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Button
          type="button"
          variant="secondary"
          disabled={busy !== null || tooSoon}
          onClick={() => void send()}
        >
          {busy === "sending" ? t("sending") : asked ? t("resend") : t("send")}
        </Button>
      </div>
      {tooSoon ? (
        <p className="text-xs text-muted">
          {t.rich("resendAt", { time: () => <DateTime value={resendAt} style="time" /> })}
        </p>
      ) : null}
    </div>
  );

  return (
    <form onSubmit={verify} noValidate className="flex flex-col gap-3">
      {asked ? null : sendRow}
      {resendAt !== null ? (
        <Alert tone="info">
          {t.rich("sent", {
            phone: () => (
              <span className="whitespace-nowrap">
                <Ltr>{formatPhone(phone)}</Ltr>
              </span>
            ),
          })}
        </Alert>
      ) : null}
      {asked ? (
        <div className="flex flex-wrap items-start gap-3">
          <Field label={t("label")} error={fieldError} className="min-w-40">
            <Input
              ref={input}
              dir="ltr"
              inputMode="numeric"
              autoComplete="off"
              readOnly={busy === "checking"}
              value={code}
              onChange={(e) => {
                setCode(toLatinDigits(e.target.value).replace(/\D/g, "").slice(0, CODE_LENGTH));
                setNotice(null);
              }}
            />
          </Field>
          {/* Level with the input, under its label, also when an error shows below. */}
          <Button type="submit" className="sm:mt-5.5" disabled={busy !== null}>
            {busy === "checking" ? t("checking") : t("check")}
          </Button>
        </div>
      ) : null}
      {asked ? sendRow : null}
      {notice?.kind === "limited" ? (
        <Alert tone="warning">
          {notice.day
            ? t.rich("limitedDay", { time: () => <DateTime value={notice.until} /> })
            : t.rich("limited", { time: () => <DateTime value={notice.until} style="time" /> })}
        </Alert>
      ) : notice?.kind === "phoneTaken" ? (
        <Alert tone="error">{t("phoneTaken")}</Alert>
      ) : notice?.kind === "forbidden" ? (
        <Alert tone="error">{errors("forbidden")}</Alert>
      ) : notice?.kind === "unavailable" ? (
        <Alert tone="error">{t("unavailable")}</Alert>
      ) : null}
    </form>
  );
}
