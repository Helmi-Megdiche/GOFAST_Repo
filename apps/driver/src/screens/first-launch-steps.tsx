import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button, CodeInput, Field, Icon, Input, Ltr } from "@fastgo/ui";
import { CODE_LENGTH, maskPhone } from "@fastgo/domain";
import { formatDate } from "@fastgo/i18n";
import { PinPad, usePinEntry } from "@/components/pin-pad";
import { serverClock } from "@/lib/server-clock";
import { DarkFrame } from "./dark-frame";

export type PhoneError = "invalid" | "storage" | "unavailable";
export type CodeNotice = { kind: "sent" } | { kind: "already"; at: number };
export type CodeError =
  | { kind: "wrong"; attemptsLeft: number }
  | { kind: "incomplete" | "expired" | "noCode" | "busy" | "locked" | "storage" | "unavailable" };
export type PinMessage = "mismatch" | "error";
export type PinFailure = "storage" | "unavailable";

const BACK =
  "inline-flex size-12 flex-none items-center justify-center rounded-full border-0 bg-transparent cursor-pointer";

/** The light chrome of the phone and code steps (AC03, AC04): back, heading, form with the main action at the bottom. */
function LightStep({
  back,
  title,
  onSubmit,
  children,
  actions,
}: {
  back: ReactNode;
  title: ReactNode;
  onSubmit: () => void;
  children: ReactNode;
  actions: ReactNode;
}) {
  return (
    <main
      id="main"
      className="mx-auto flex min-h-dvh w-full max-w-xl flex-col gap-4 bg-surface px-4 pt-[calc(0.5rem+var(--inset-top))] pb-[calc(1rem+var(--inset-bottom))]"
    >
      <div>{back}</div>
      {title}
      <form
        noValidate
        className="flex flex-1 flex-col gap-4"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        {children}
        <div className="mt-auto flex flex-col gap-2 pt-4">{actions}</div>
      </form>
    </main>
  );
}

const TITLE = "text-2xl font-bold text-ink";

export function PhoneStep({
  value,
  onChange,
  onSubmit,
  error,
  busy,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  error: PhoneError | null;
  busy: boolean;
}) {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const message =
    error === "invalid"
      ? t("firstLaunch.phone.invalid")
      : error === "storage"
        ? t("firstLaunch.storage")
        : error === "unavailable"
          ? t("genericError")
          : null;
  return (
    <LightStep
      back={
        <Link
          to={`/${locale}/connexion`}
          aria-label={t("firstLaunch.back")}
          className={`${BACK} text-ink`}
        >
          <Icon name="al" />
        </Link>
      }
      title={<h1 className={TITLE}>{t("firstLaunch.phone.title")}</h1>}
      onSubmit={onSubmit}
      actions={
        <Button type="submit" size="lg" fullWidth disabled={busy}>
          {busy ? t("firstLaunch.phone.sending") : t("firstLaunch.phone.submit")}
        </Button>
      }
    >
      <p className="text-muted">{t("firstLaunch.phone.text")}</p>
      <Field
        label={t("firstLaunch.phone.label")}
        error={message === null ? undefined : <span role="alert">{message}</span>}
      >
        <Input
          ref={input}
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          dir="ltr"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
    </LightStep>
  );
}

/** Whole seconds until `at` on the server's time, counted down once a second. */
function useSecondsUntil(at: number): number {
  const [, tick] = useState(0);
  const left = Math.max(0, Math.ceil((at - serverClock.nowMs()) / 1000));
  const waiting = left > 0;
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [waiting]);
  return left;
}

export function CodeStep({
  phone,
  value,
  onChange,
  onSubmit,
  onResend,
  onChangeNumber,
  resendAt,
  lockedUntil,
  notice,
  error,
  busy,
  saving,
}: {
  phone: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onResend: () => void;
  onChangeNumber: () => void;
  resendAt: number;
  lockedUntil: number | null;
  notice: CodeNotice | null;
  error: CodeError | null;
  busy: boolean;
  saving: boolean;
}) {
  const t = useTranslations("driverApp");
  const locale = useLocale();
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const seconds = useSecondsUntil(resendAt);
  const locked = lockedUntil !== null;
  const length = String(CODE_LENGTH);
  // On arrival and after each refusal the driver types here.
  useEffect(() => input.current?.focus(), [error?.kind, busy]);
  const time = (at: number) => (): ReactNode => <Ltr>{formatDate(at, locale, "time")}</Ltr>;

  let message: ReactNode = null;
  if (locked) message = t.rich("firstLaunch.code.locked", { at: time(lockedUntil) });
  else if (error?.kind === "wrong") {
    message = t("firstLaunch.code.wrong", { count: error.attemptsLeft });
  } else if (error?.kind === "incomplete") {
    message = t("firstLaunch.code.incomplete", { length });
  } else if (error?.kind === "expired") message = t("firstLaunch.code.expired");
  else if (error?.kind === "noCode") message = t("firstLaunch.code.noCode");
  else if (error?.kind === "busy") message = t("firstLaunch.code.busy");
  else if (error?.kind === "storage") message = t("firstLaunch.storage");
  else if (error?.kind === "unavailable") message = t("genericError");

  return (
    <LightStep
      back={
        <button
          type="button"
          aria-label={t("firstLaunch.code.changeNumber")}
          className={`${BACK} text-ink`}
          disabled={busy}
          onClick={onChangeNumber}
        >
          <Icon name="al" />
        </button>
      }
      title={<h1 className={TITLE}>{t("firstLaunch.code.title")}</h1>}
      onSubmit={onSubmit}
      actions={
        <Button type="submit" size="lg" fullWidth disabled={busy || locked}>
          {saving ? t("firstLaunch.pin.saving") : t("firstLaunch.code.submit")}
        </Button>
      }
    >
      <p className="text-muted">
        {t.rich("firstLaunch.code.sentTo", {
          phone: (): ReactNode => <Ltr>{maskPhone(phone)}</Ltr>,
        })}
      </p>
      {notice?.kind === "sent" ? (
        <Alert>{t("firstLaunch.code.sent")}</Alert>
      ) : notice?.kind === "already" ? (
        <Alert>{t.rich("firstLaunch.code.already", { at: time(notice.at) })}</Alert>
      ) : null}
      <CodeInput
        ref={input}
        length={CODE_LENGTH}
        value={value}
        onValueChange={onChange}
        aria-label={t("firstLaunch.code.label", { length })}
        invalid={message !== null}
        aria-describedby={message === null ? undefined : errorId}
      />
      {message === null ? null : (
        <div id={errorId}>
          <Alert tone="error">{message}</Alert>
        </div>
      )}
      {locked ? null : seconds > 0 ? (
        <p className="text-center text-sm text-muted">
          {t("firstLaunch.code.resendIn", { seconds: String(seconds) })}
        </p>
      ) : (
        <Button variant="ghost" disabled={busy} onClick={onResend}>
          {t("firstLaunch.code.resend")}
        </Button>
      )}
      <p className="text-center text-sm text-muted">{t("firstLaunch.code.help")}</p>
    </LightStep>
  );
}

/** The dark PIN steps (like AL01): choose, then type again. */
export function PinStep({
  stage,
  message,
  failure,
  busy,
  onPin,
  onRetry,
  onBack,
}: {
  stage: "choose" | "confirm";
  message: PinMessage | null;
  failure: PinFailure | null;
  busy: boolean;
  onPin: (pin: string) => void;
  onRetry: () => void;
  onBack: () => void;
}) {
  const t = useTranslations("driverApp");
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const entry = usePinEntry({ blocked: () => busy || failure !== null, onComplete: onPin });

  return (
    <DarkFrame
      back={
        <button
          type="button"
          aria-label={t("firstLaunch.back")}
          className={`${BACK} self-start text-on-inverse`}
          disabled={busy}
          onClick={onBack}
        >
          <Icon name="al" />
        </button>
      }
    >
      <h1 ref={heading} tabIndex={-1} className="text-center text-lg font-semibold">
        {t(`firstLaunch.pin.${stage}`)}
      </h1>
      <PinPad entry={entry} busy={busy} locked={failure !== null}>
        {busy ? (
          <p role="status" className="text-center text-on-inverse-muted">
            {t("firstLaunch.pin.saving")}
          </p>
        ) : null}
        {failure !== null ? (
          <>
            <Alert tone="error">
              {failure === "storage" ? t("firstLaunch.storage") : t("genericError")}
            </Alert>
            <Button variant="secondary" onClick={onRetry}>
              {t("retry")}
            </Button>
          </>
        ) : message !== null ? (
          <Alert tone="error">
            {message === "mismatch" ? t("firstLaunch.pin.mismatch") : t("genericError")}
          </Alert>
        ) : null}
      </PinPad>
      <p className="text-center text-xs text-on-inverse-muted">{t("firstLaunch.pin.footer")}</p>
    </DarkFrame>
  );
}
