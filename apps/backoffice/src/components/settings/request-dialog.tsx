"use client";

import { useId, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { formatKg } from "@fastgo/domain";
import { Alert, Button, Checkbox, Dialog, Field, Input, Ltr, Textarea } from "@fastgo/ui";
import {
  TEXT_LANGS,
  createSettingChange,
  fetchAllPending,
  formatTime,
  isDeliverySetting,
  isKeptSetting,
  parseSettingPlace,
  parseSettingTexts,
  parseSettingValue,
  pendingFor,
  type SettingChange,
  type PlaceDraft,
  type PlaceField,
  type SettingChangeName,
  type SettingPoint,
  type SettingRefusal,
  type SettingTexts,
  type TextLang,
  aboveCeiling,
  type CeilingPair,
} from "@/lib/settings";
import { Money, Name } from "../format";
import { useRead } from "../orders/use-read";
import { StepFields } from "../step-fields";
import { useCreateStepWith } from "../use-step";
import { PlaceFields } from "./place-fields";
import {
  AllTexts,
  LocalText,
  PointText,
  SettingValueText,
  isWritten,
  useSettingName,
} from "./shared";

export type RequestTarget = {
  setting: SettingChangeName;
  unit: string;
  value: number | null;
  /** The text in force, for the unit `texts`, or the address, for the unit `place`. */
  texts?: SettingTexts | null;
  /** The point in force, for the unit `place`. */
  point?: SettingPoint | null;
  nullable: boolean;
  minimum: number;
  maximum: number;
  /** The credit ceiling of one contract (R211). */
  contract?: { id: string; company: string };
  /** R207: for a surcharge amount or ceiling, the other one in force. */
  pair?: CeilingPair;
};

type FieldProblem =
  | "required"
  | "invalid"
  | "invalidTime"
  | "invalidPhone"
  | "outOfBounds"
  | "amountAboveCeiling"
  | "ceilingBelowAmount"
  | "unchanged"
  | "textsRequired"
  | "textsTooLong"
  | "addressRequired"
  | "addressTooLong"
  | "pointRequired"
  | "pointInvalid"
  | "pointOutside";
const UNITS = [
  "millimes",
  "percent",
  "hour",
  "seconds",
  "minutes",
  "count",
  "meters",
  "hours",
  "days",
  "months",
  "time",
  "grams",
  "centimeters",
  "phone",
] as const;
/** What the box that takes the value away says, by unit. */
const OFF_LABELS: Record<
  string,
  "noPeriod" | "noLimit" | "noTime" | "noTexts" | "noPhone" | "noPlace"
> = {
  place: "noPlace",
  months: "noPeriod",
  grams: "noLimit",
  centimeters: "noLimit",
  time: "noTime",
  texts: "noTexts",
  phone: "noPhone",
};
const NO_TEXTS: SettingTexts = { fr: "", ar: "", en: "" };
/** The fields of an address as they open: what is in force. */
const placeOf = ({ texts, point }: RequestTarget): PlaceDraft => ({
  ...(texts ?? NO_TEXTS),
  lat: point ? String(point.lat) : "",
  lng: point ? String(point.lng) : "",
});

/**
 * "Demander un changement" (DR34, CC3), for a setting, a surcharge value or a credit ceiling. It stays mounted, so a cut keeps the key for
 * the retry (R202). `onClose(sent, stale)`: `stale` after a refusal or a cut, as the screen behind may be out of date.
 */
export function RequestDialog({
  target,
  onClose,
}: {
  target: RequestTarget | null;
  onClose: (sent: boolean, stale: boolean) => void;
}) {
  const t = useTranslations("backoffice.settings.request");
  const a = useTranslations("backoffice.settings");
  const locale = useLocale() as Locale;
  const refusals = useTranslations("backoffice.settings.errors");
  const step = useCreateStepWith<SettingChange, SettingRefusal>((refusal) => refusals(refusal));
  const send = useId();
  const [text, setText] = useState("");
  const [off, setOff] = useState(false);
  const [problem, setProblem] = useState<FieldProblem | null>(null);
  // Null while untouched: the fields show the text in force, so a correction is not typed again.
  const [draft, setDraft] = useState<SettingTexts | null>(null);
  const [badLang, setBadLang] = useState<TextLang>("fr");
  const areas = useRef<Partial<Record<TextLang, HTMLTextAreaElement>>>({});
  // FE-12: as `draft`, for an address and its point.
  const [place, setPlace] = useState<PlaceDraft | null>(null);
  const [badField, setBadField] = useState<PlaceField>("fr");
  const placeInputs = useRef<Partial<Record<PlaceField, HTMLElement>>>({});
  const bound = (n: number, unit: string) => (unit === "grams" ? formatKg(n, locale) : n);
  // A tolerance is a gap, not a largest weight.
  const labelKey =
    target?.setting === "weight_tolerance_flat_g"
      ? "gramsGap"
      : target?.setting === "weight_tolerance_flat_up_to_g"
        ? "gramsUpTo"
        : (UNITS.find((u) => u === target?.unit) ?? "number");
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLInputElement>(null);

  const close = (sent: boolean) => {
    const stale = step.error !== null;
    step.setError(null);
    step.setUnsure(false);
    setText("");
    setOff(false);
    setProblem(null);
    setDraft(null);
    setPlace(null);
    onClose(sent, stale);
  };
  async function submit(to: RequestTarget) {
    const change =
      to.unit === "texts" ? readTexts(to) : to.unit === "place" ? readPlace(to) : readValue(to);
    if (!change) return;
    setProblem(null);
    const body = {
      setting: to.setting,
      ...change,
      ...(to.contract ? { contract_id: to.contract.id } : {}),
    };
    const done = await step.run(JSON.stringify(body), (client, key) =>
      createSettingChange(client, body, key),
    );
    if (done) close(true);
  }
  function readValue(to: RequestTarget) {
    const parsed = parseSettingValue(text, off, { ...to, current: to.value }, locale);
    if (parsed.ok && !(to.pair && aboveCeiling(to.pair, parsed.value)))
      return { value: parsed.value };
    if (parsed.ok)
      setProblem(to.pair?.side === "ceiling" ? "ceilingBelowAmount" : "amountAboveCeiling");
    else setProblem(parsed.error === "bounds" ? "outOfBounds" : parsed.error);
    (off ? box : input).current?.focus();
    return null;
  }
  function readTexts(to: RequestTarget) {
    const current = to.texts ?? null;
    const parsed = parseSettingTexts(draft ?? current ?? NO_TEXTS, off, {
      nullable: to.nullable,
      current,
    });
    if (parsed.ok) return { value: null, texts: parsed.texts };
    const lang = parsed.error === "unchanged" ? "fr" : parsed.lang;
    setBadLang(lang);
    setProblem(parsed.error);
    (off ? box.current : areas.current[lang])?.focus();
    return null;
  }
  function readPlace(to: RequestTarget) {
    const parsed = parseSettingPlace(place ?? placeOf(to), off, {
      texts: to.texts ?? null,
      point: to.point ?? null,
    });
    if (parsed.ok) return { value: null, texts: parsed.texts, point: parsed.point };
    const field = parsed.error === "unchanged" ? "fr" : parsed.field;
    setBadField(field);
    setProblem(parsed.error);
    (off ? box.current : placeInputs.current[field])?.focus();
    return null;
  }
  return (
    <Dialog
      open={target !== null}
      onClose={() => {
        if (target) close(false);
      }}
      locked={step.busy}
      title={t("title")}
      actions={
        <>
          <Button type="submit" variant="ghost" disabled={step.busy}>
            {t("cancel")}
          </Button>
          <Button
            id={send}
            onClick={() => target && void submit(target)}
            disabled={step.busy}
            aria-busy={step.busy}
          >
            {step.busy ? t("sending") : t("submit")}
          </Button>
        </>
      }
    >
      {target ? (
        <StepFields step={step} send={send} className="flex flex-col gap-4 text-start">
          <Current target={target} />
          {target.unit === "place" ? (
            <PlaceFields
              value={place ?? placeOf(target)}
              onChange={setPlace}
              off={off}
              problem={!off && problem ? { field: badField, message: t(problem) } : null}
              register={(field, node) => {
                placeInputs.current[field] = node ?? undefined;
              }}
            />
          ) : target.unit === "texts" ? (
            <div className="flex flex-col gap-3">
              <p className="text-2xs text-muted">{t("textsHint")}</p>
              {TEXT_LANGS.map((lang) => (
                <Field
                  key={lang}
                  label={t(`texts.${lang}`)}
                  required={!off}
                  error={!off && problem && badLang === lang ? t(problem) : undefined}
                >
                  <Textarea
                    ref={(node) => {
                      areas.current[lang] = node ?? undefined;
                    }}
                    lang={lang}
                    dir={lang === "ar" ? "rtl" : "ltr"}
                    rows={4}
                    disabled={off}
                    value={(draft ?? target.texts ?? NO_TEXTS)[lang]}
                    onChange={(e) =>
                      setDraft({ ...(draft ?? target.texts ?? NO_TEXTS), [lang]: e.target.value })
                    }
                  />
                </Field>
              ))}
            </div>
          ) : (
            <Field
              label={t(`label.${labelKey}`)}
              required
              hint={
                target.unit === "phone"
                  ? t("phoneHint")
                  : target.unit === "millimes" || target.unit === "time"
                    ? undefined
                    : t.rich("bounds", {
                        min: () => <Ltr>{bound(target.minimum, target.unit)}</Ltr>,
                        max: () => <Ltr>{bound(target.maximum, target.unit)}</Ltr>,
                      })
              }
              error={problem ? t(problem) : undefined}
            >
              <Input
                ref={input}
                dir="ltr"
                type={target.unit === "phone" ? "tel" : undefined}
                inputMode={
                  target.unit === "millimes" || target.unit === "grams"
                    ? "decimal"
                    : target.unit === "phone"
                      ? "tel"
                      : target.unit === "time"
                        ? "text"
                        : "numeric"
                }
                placeholder={target.unit === "time" ? formatTime(17 * 60 + 30) : undefined}
                autoComplete="off"
                disabled={off}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </Field>
          )}
          {isWritten(target.unit) && off && problem ? (
            <Alert tone="error">{t(problem)}</Alert>
          ) : null}
          {target.nullable ? (
            <Checkbox
              ref={box}
              label={t(OFF_LABELS[target.unit] ?? "disable")}
              checked={off}
              onChange={(e) => {
                setOff(e.target.checked);
                setProblem(null);
              }}
            />
          ) : null}
          {target.setting === "auto_dispatch_lead_minutes" ? <p>{a("autoDispatchNote")}</p> : null}
          {isDeliverySetting(target.setting) ? <p>{a("deliveryNote")}</p> : null}
          {isKeptSetting(target.setting) ? <p>{a("keptNote")}</p> : null}
          {target.setting === "recipient_answer_hours" ||
          target.setting === "depot_keeping_hours" ? (
            <p>{a("answerKeepNote")}</p>
          ) : null}
          {target.unit === "months" ? <Alert tone="warning">{t("periodNote")}</Alert> : null}
          <p>{t("note")}</p>
          {step.error ? <Alert tone="error">{step.error}</Alert> : null}
        </StepFields>
      ) : null}
    </Dialog>
  );
}

/** What is in force, and whether a request already waits for it. */
function Current({ target }: { target: RequestTarget }) {
  const t = useTranslations("backoffice.settings.request");
  const a = useTranslations("backoffice.settings");
  const name = useSettingName();
  const contract = target.contract?.id ?? null;
  const { answer } = useRead(
    (client) =>
      fetchAllPending(client, {
        setting: target.setting,
        ...(contract ? { contract_id: contract } : {}),
      }),
    `pending:${target.setting}:${contract ?? ""}`,
  );
  const waiting =
    answer?.status === "ok" ? pendingFor(answer.items, target.setting, contract) : undefined;
  return (
    <>
      <p className="font-semibold text-ink">{name(target.setting)}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ink">
        {target.contract ? (
          <>
            <dt>{t("company")}</dt>
            <dd>
              <Name>{target.contract.company}</Name>
            </dd>
          </>
        ) : null}
        <dt>{t("current")}</dt>
        <dd className="min-w-0">
          {isWritten(target.unit) ? (
            <>
              <LocalText texts={target.texts ?? null} />
              <PointText point={target.point} />
            </>
          ) : target.contract && target.value !== null ? (
            <Money millimes={target.value} />
          ) : (
            <SettingValueText value={target.value} unit={target.unit} exact />
          )}
        </dd>
      </dl>
      {waiting ? (
        <Alert tone="warning">
          {isWritten(waiting.unit)
            ? // The sentence of a value ends with a full stop, which would dangle under a text.
              a.rich("waiting", {
                value: () => (
                  <>
                    <AllTexts
                      texts={waiting.texts_after}
                      empty={t(waiting.unit === "place" ? "noPlace" : "noTexts")}
                      address={waiting.unit === "place"}
                    />
                    <PointText point={waiting.point_after} />
                  </>
                ),
              })
            : t.rich("already", {
                value: () => (
                  <SettingValueText value={waiting.value_after} unit={waiting.unit} exact />
                ),
              })}
        </Alert>
      ) : null}
    </>
  );
}
