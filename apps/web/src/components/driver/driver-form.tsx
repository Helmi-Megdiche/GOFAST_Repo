"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useTranslations } from "next-intl";
import { formatPhone, MAX_ATTACHMENT_BYTES, MAX_DRIVER_APPLICATION_BYTES } from "@fastgo/domain";
import { Alert, Button, Card, Field, Icon, Input, Ltr, Select } from "@fastgo/ui";
import { Confirmation } from "@/components/confirmation";
import { CaptchaAltcha } from "@/components/contact/captcha-altcha";
import { CaptchaMock } from "@/components/contact/captcha-mock";
import { Link } from "@/i18n/navigation";
import { driverApplicationPort } from "@/lib/data";
import { DRIVER_DOCUMENTS, DRIVER_VEHICLES, type DriverDocumentCode } from "@/lib/data/driver";
import { readDraft, removeDraft, sessionStore, writeDraft } from "@/lib/driver/application-draft";
import { driverFormSchema, type DriverFormValues } from "@/lib/forms/schemas";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { PaperCard } from "./paper-card";
import { usePaperQueue } from "./use-paper-queue";

type Upload = { token: string; expiresAt: string };
type CaptchaProblem = "required" | "failed" | "expired";
type StartProblem = { status: "unavailable" } | { status: "wait"; seconds: number | null };

const EMPTY: DriverFormValues = { fullName: "", phone: "", vehicle: "motorbike" };

const focusIn = (selector: string) => document.querySelector<HTMLElement>(selector)?.focus();
const focusPaper = (kind: DriverDocumentCode) => focusIn(`[data-document="${kind}"] [data-choose]`);

/**
 * Driver application (W08, FE-05, BO-11). The captcha opens an application (an upload token), the six
 * papers go up one by one as they are picked, then the text fields send it. Files stay in memory; a
 * draft without them survives a reload (lib/driver/application-draft.ts).
 */
export function DriverForm() {
  const t = useTranslations("driver");
  const serverErrors = useTranslations("forms.serverErrors");
  const contact = useTranslations("contact.errors");
  const message = useErrorMessage();
  const [port] = useState(() => driverApplicationPort());

  const [upload, setUpload] = useState<Upload | null>(null);
  // The token of now, for what runs after an await.
  const uploadRef = useRef<Upload | null>(null);
  const [captcha, setCaptcha] = useState("");
  const [captchaProblem, setCaptchaProblem] = useState<CaptchaProblem | null>(null);
  const [startProblem, setStartProblem] = useState<StartProblem | null>(null);
  const starting = useRef<Promise<void> | null>(null);
  const captchaBox = useRef<HTMLDivElement>(null);

  const [ready, setReady] = useState(false);
  const [restored, setRestored] = useState(false);
  /** A send was tried: every empty paper then says it is needed. */
  const [tried, setTried] = useState(false);
  const [posting, setPosting] = useState(false);
  /** An answer was lost: the application may be recorded, and the API ignores a second body. */
  const [maybeSent, setMaybeSent] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [done, setDone] = useState<{ reference: string; phone: string } | null>(null);

  const {
    register,
    handleSubmit,
    control,
    getValues,
    setValue,
    setError,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<DriverFormValues>({
    resolver: zodResolver(driverFormSchema),
    defaultValues: EMPTY,
  });
  // Says when something was typed. What is kept is read from getValues, which also knows what was
  // typed before hydration.
  const watched = useWatch({ control });
  const vehicle = watched.vehicle;

  const open = (next: Upload | null) => {
    uploadRef.current = next;
    setUpload(next);
  };

  /** The application's token is gone: the captcha comes back; what was typed and picked stays. */
  const expired = () => {
    open(null);
    setCaptcha("");
    setCaptchaProblem("expired");
    setMaybeSent(false);
  };

  const { queue, papers } = usePaperQueue(port, expired);
  const stored = DRIVER_DOCUMENTS.filter((kind) => papers[kind].state.status === "stored");
  const storedKey = stored.join(",");
  const locked = maybeSent || isSubmitting;

  // After hydration: what a reload left, never over what was typed while the scripts loaded.
  useEffect(() => {
    let gone = false;
    const restore = () => {
      if (gone) return;
      const draft = readDraft(sessionStore(), new Date());
      const keep = (field: keyof DriverFormValues) => {
        if (!draft) return;
        // A locked draft may be recorded as it is: what the screen shows is what was sent.
        if (draft.maybeSent || getValues(field) === EMPTY[field]) setValue(field, draft[field]);
      };
      keep("fullName");
      keep("phone");
      keep("vehicle");
      if (draft) {
        if (draft.token && draft.expiresAt) {
          open({ token: draft.token, expiresAt: draft.expiresAt });
          queue.setToken(draft.token);
          queue.restore(draft.stored);
          setMaybeSent(draft.maybeSent);
        }
        if (draft.expired) setCaptchaProblem("expired");
        setRestored(true);
      }
      setReady(true);
    };
    queueMicrotask(restore);
    return () => {
      gone = true;
    };
  }, [getValues, setValue, queue]);

  useEffect(() => {
    if (!ready || done) return;
    const { fullName, phone, vehicle } = getValues();
    const untouched = !upload && !fullName && !phone && vehicle === EMPTY.vehicle;
    if (untouched) return removeDraft(sessionStore());
    writeDraft(sessionStore(), {
      token: upload?.token ?? null,
      expiresAt: upload?.expiresAt ?? null,
      stored: storedKey ? (storedKey.split(",") as DriverDocumentCode[]) : [],
      fullName,
      phone,
      vehicle,
      // Before the answer too: a page reloaded while sending may have sent.
      maybeSent: maybeSent || posting,
    });
  }, [ready, done, upload, storedKey, watched, getValues, maybeSent, posting]);

  const start = (payload: string) => {
    if (starting.current) return;
    setStartProblem(null);
    starting.current = port.start(payload).then((result) => {
      starting.current = null;
      switch (result.status) {
        case "started": {
          // The widget goes away: its focus moves to what replaces it.
          if (captchaBox.current?.contains(document.activeElement)) captchaBox.current.focus();
          open({ token: result.token, expiresAt: result.expiresAt });
          setCaptcha("");
          setCaptchaProblem(null);
          queue.setToken(result.token);
          return;
        }
        case "captchaFailed":
          setCaptcha("");
          setCaptchaProblem("failed");
          return;
        case "wait":
          setStartProblem({ status: "wait", seconds: result.retryAfterSeconds });
          return;
        case "unavailable":
          setStartProblem({ status: "unavailable" });
      }
    });
  };

  const focusCaptcha = () => {
    const box = captchaBox.current;
    (box?.querySelector<HTMLElement>("[data-retry-start], input") ?? box)?.focus();
  };

  const needCaptcha = () => {
    setCaptchaProblem((problem) => problem ?? "required");
    focusCaptcha();
  };

  const startOver = () => {
    // What is being sent stays on the screen.
    if (isSubmitting) return;
    removeDraft(sessionStore());
    queue.clear();
    reset(EMPTY);
    open(null);
    setCaptcha("");
    setCaptchaProblem(null);
    setStartProblem(null);
    setMaybeSent(false);
    setRestored(false);
    setTried(false);
    setServerError(null);
    // The button goes away with the draft: the focus starts the form again.
    focusIn('input[name="fullName"]');
  };

  const waitText = (seconds: number | null) =>
    seconds === null
      ? contact("waitSoon")
      : contact("wait", { minutes: Math.max(1, Math.ceil(seconds / 60)) });

  const send = async (values: DriverFormValues) => {
    setTried(true);
    setServerError(null);
    await starting.current;
    if (!uploadRef.current) return needCaptcha();
    await queue.settle();
    const current = uploadRef.current;
    if (!current) return focusCaptcha();
    const bad = DRIVER_DOCUMENTS.find((kind) => queue.papers()[kind].state.status !== "stored");
    if (bad) return focusPaper(bad);

    setPosting(true);
    const result = await port.submit({ ...values, token: current.token });
    setPosting(false);
    switch (result.status) {
      case "created":
        removeDraft(sessionStore());
        queue.clear();
        setDone({ reference: result.reference, phone: formatPhone(values.phone) });
        return;
      case "unavailable":
        setMaybeSent(true);
        return;
      case "wait":
        // Says nothing about an earlier send: the lock stays as it is.
        setServerError(waitText(result.retryAfterSeconds));
        return;
    }
    // Only these two say that nothing is recorded under this token. Any other refusal is about this
    // request and says nothing of an earlier one: the lock stays as it is.
    switch (result.status) {
      case "expired":
        queue.expire();
        expired();
        focusCaptcha();
        return;
      case "missing":
        setMaybeSent(false);
        queue.missing(result.documents);
        focusPaper(result.documents[0]!);
        return;
      case "rejected":
        setServerError(t("form.rejected"));
        return;
      case "invalid": {
        let focus = true;
        for (const field of ["fullName", "phone", "vehicle"] as const) {
          const code = result.fields[field];
          if (!code) continue;
          if (code === "invalid") setServerError(contact("invalid"));
          else setError(field, { message: code }, { shouldFocus: focus });
          focus = false;
        }
      }
    }
  };

  // The text fields take the focus themselves; the rest is shown, and said, at the same time.
  const refused = () => {
    setTried(true);
    if (!uploadRef.current) setCaptchaProblem((problem) => problem ?? "required");
  };

  if (done) {
    return (
      <Confirmation className="md:basis-[440px]">
        <Card className="flex flex-col gap-3">
          <Alert tone="success">
            <b>{t("success.title")}</b>
            <br />
            {t("success.reference")} <Ltr mono>{done.reference}</Ltr>
            <br />
            {t("success.text")}
          </Alert>
          <p className="text-sm text-ink">{t("success.keep")}</p>
          <p className="text-sm text-ink">
            {t.rich("success.contact", {
              number: done.phone,
              phone: (chunks) => <Ltr className="whitespace-nowrap">{chunks}</Ltr>,
            })}
          </p>
        </Card>
      </Confirmation>
    );
  }

  const captchaError =
    captchaProblem === "failed"
      ? serverErrors("captchaFailed")
      : captchaProblem === "expired"
        ? t("form.expired")
        : captchaProblem === "required"
          ? message("captchaRequired")
          : undefined;
  const captchaProps = {
    token: captcha,
    onToken: (payload: string) => {
      setCaptcha(payload);
      setStartProblem(null);
      if (payload) {
        setCaptchaProblem(null);
        start(payload);
      }
    },
    error: captchaError,
  };
  const tooMany = DRIVER_DOCUMENTS.some((kind) => {
    const { state } = papers[kind];
    return state.status === "failed" && state.reason === "tooManyUploads";
  });
  const sendingDocuments = isSubmitting && !posting && stored.length < DRIVER_DOCUMENTS.length;

  return (
    <Card
      as="form"
      method="post"
      noValidate
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        // aria-disabled keeps the focus on the button while sending: ignore a second submit.
        if (isSubmitting) event.preventDefault();
        // Made here, not during render: what it calls reads refs.
        else void handleSubmit(send, refused)(event);
      }}
      className="flex flex-col gap-4 md:basis-[440px]"
    >
      <h2 className="text-d3">{t("form.title")}</h2>
      {restored ? (
        <Alert tone="info">
          <span className="block">{t("form.restored")}</span>
          <Button
            variant="ghost"
            className="mt-2"
            aria-disabled={isSubmitting || undefined}
            onClick={startOver}
          >
            {t("form.startOver")}
          </Button>
        </Alert>
      ) : null}
      <Field label={t("form.fullName")} error={message(errors.fullName?.message)} required>
        <Input
          autoComplete="name"
          readOnly={locked}
          className="read-only:bg-fill-subtle"
          {...register("fullName")}
        />
      </Field>
      <Field label={t("form.phone")} error={message(errors.phone?.message)} required>
        <Input
          type="tel"
          dir="ltr"
          autoComplete="tel"
          placeholder="+216 20 000 000"
          readOnly={locked}
          className="read-only:bg-fill-subtle"
          {...register("phone")}
        />
      </Field>
      <Field label={t("form.vehicle")}>
        {/* A select has no readOnly, and `disabled` would drop it: the other choices close. */}
        <Select aria-disabled={locked || undefined} {...register("vehicle")}>
          {DRIVER_VEHICLES.map((code) => (
            <option key={code} value={code} disabled={locked && code !== vehicle}>
              {t(`form.vehicles.${code}`)}
            </option>
          ))}
        </Select>
      </Field>

      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="text-d3">{t("form.documentsTitle")}</h3>
        <p className="text-xs font-medium text-muted">
          {t("form.documentsCount", { count: stored.length, total: DRIVER_DOCUMENTS.length })}
        </p>
      </div>
      <div className="-mt-2 flex flex-col gap-1">
        <p className="text-2xs text-muted">
          {t("form.documentsHint", {
            size: MAX_ATTACHMENT_BYTES / (1024 * 1024),
            total: MAX_DRIVER_APPLICATION_BYTES / (1024 * 1024),
          })}
        </p>
        <p className="text-2xs">
          <Link href="/legal/confidentialite" className="text-ink underline">
            {t("form.privacy")}
          </Link>
        </p>
      </div>

      <div ref={captchaBox} tabIndex={-1} data-captcha className="flex flex-col gap-2">
        {upload ? (
          <p className="flex items-center gap-1.5 text-2xs font-medium text-success">
            <Icon name="check" size="sm" />
            {t("form.verified")}
          </p>
        ) : (
          <>
            {port.kind === "api" ? (
              <CaptchaAltcha {...captchaProps} />
            ) : (
              <CaptchaMock {...captchaProps} />
            )}
            {startProblem ? (
              <Alert tone="error">
                <span className="block">
                  {startProblem.status === "wait"
                    ? waitText(startProblem.seconds)
                    : t("form.startUnavailable")}
                </span>
                <Button
                  data-retry-start
                  variant="ghost"
                  className="mt-2"
                  onClick={() => start(captcha)}
                >
                  {t("form.retry")}
                </Button>
              </Alert>
            ) : null}
          </>
        )}
      </div>

      {DRIVER_DOCUMENTS.map((kind) => (
        <PaperCard
          key={kind}
          kind={kind}
          paper={papers[kind]}
          hasToken={upload !== null}
          required={tried}
          locked={locked}
          onPick={(file) => queue.pick(kind, file)}
          onRetry={() => queue.retry(kind)}
        />
      ))}

      {maybeSent ? <Alert tone="error">{t("form.maybeSent")}</Alert> : null}
      {serverError ? <Alert tone="error">{serverError}</Alert> : null}
      {(maybeSent || tooMany) && !restored ? (
        <Button variant="ghost" aria-disabled={isSubmitting || undefined} onClick={startOver}>
          {t("form.startOver")}
        </Button>
      ) : null}
      <Button type="submit" fullWidth aria-disabled={isSubmitting || undefined}>
        {sendingDocuments
          ? t("form.sendingDocuments")
          : isSubmitting
            ? t("form.sending")
            : t("form.submit")}
      </Button>
    </Card>
  );
}
