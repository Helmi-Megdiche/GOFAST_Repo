"use client";

import { useRef, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, Checkbox, Field, Input, Select } from "@fastgo/ui";
import { DelegationSelect } from "@/components/order/delegation-select";
import type { Catalog } from "@/lib/data/ports";
import { ShopifyApiError, ShopifyUnavailableError, type ShopifySettings } from "@/lib/shopify/api";

/** Those of the WooCommerce extension. PROVISIONAL (cahier silent). */
const DEFAULTS: ShopifySettings = {
  automatic: true,
  pickup_address: "",
  pickup_landmark: "",
  pickup_city: "",
  pickup_days: [1, 2, 3, 4, 5, 6],
  pickup_from: "09:00",
  pickup_to: "18:00",
  lead_hours: 2,
  service: "standard",
  parcel_type: "small",
  payment_mode: "cashPickup",
  default_weight_g: 1000,
  cod_payment_name: "Cash on Delivery (COD)",
  notify_customer: false,
};

const DAYS = [1, 2, 3, 4, 5, 6, 7];
const PARCELS = ["document", "small", "medium", "large"] as const;

type Problem = "needAddress" | "badHours" | "badWeight" | "badLead" | "needCodName" | "areaRefused";

/** What the server would refuse, said before it is asked. */
function problemOf(value: ShopifySettings): Problem | null {
  if (!value.pickup_address.trim() || !value.pickup_city) return "needAddress";
  if (value.pickup_days.length === 0 || !(value.pickup_from < value.pickup_to)) return "badHours";
  if (!Number.isInteger(value.lead_hours) || value.lead_hours < 0 || value.lead_hours > 72)
    return "badLead";
  const weight = value.default_weight_g;
  if (!Number.isInteger(weight) || weight < 1 || weight > 1_000_000) return "badWeight";
  return value.cod_payment_name.trim() ? null : "needCodName";
}

/** PRO-08: the choices of the shop, for all its orders. */
export function SettingsForm({
  saved,
  zones,
  onReloadZones,
  save,
  onUnavailable,
}: {
  saved: ShopifySettings | null;
  /** Null: the délégations could not be read. */
  zones: Catalog["zones"] | null;
  onReloadZones: () => void;
  save: (settings: ShopifySettings) => Promise<void>;
  onUnavailable: () => void;
}) {
  const t = useTranslations("shopifyApp.settings");
  const app = useTranslations("shopifyApp");
  const locale = useLocale();
  const [value, setValue] = useState<ShopifySettings>(saved ?? DEFAULTS);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const messageRef = useRef<HTMLDivElement>(null);

  const set = <K extends keyof ShopifySettings>(key: K, next: ShopifySettings[K]) => {
    setValue((current) => ({ ...current, [key]: next }));
    setMessage(null);
  };

  function say(tone: "success" | "error", text: string) {
    setMessage({ tone, text });
    requestAnimationFrame(() => messageRef.current?.scrollIntoView({ block: "nearest" }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending) return;
    const problem = problemOf(value);
    if (problem) return say("error", t(problem));
    setSending(true);
    setMessage(null);
    try {
      await save(value);
      say("success", t("saved"));
    } catch (error) {
      if (error instanceof ShopifyUnavailableError) return onUnavailable();
      const reason = error instanceof ShopifyApiError ? error.reason : null;
      say(
        "error",
        reason === "pickup_city:outOfZone"
          ? t("areaRefused")
          : reason === "pickup_to:slotInvalid"
            ? t("badHours")
            : app("error.failed"),
      );
    } finally {
      setSending(false);
    }
  }

  // 1 January 2024 is a Monday.
  const dayName = (day: number) =>
    new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(
      new Date(Date.UTC(2024, 0, day)),
    );

  return (
    <Card as="section" aria-labelledby="settings-title" className="flex flex-col gap-4">
      <h2 id="settings-title" className="text-h4">
        {t("title")}
      </h2>
      {saved ? null : <Alert tone="warning">{t("first")}</Alert>}
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <Field label={t("pickupAddress")} required>
          <Input
            value={value.pickup_address}
            maxLength={300}
            autoComplete="street-address"
            dir="auto"
            onChange={(event) => set("pickup_address", event.target.value)}
          />
        </Field>
        {zones ? (
          <Field label={t("pickupArea")} required>
            <DelegationSelect
              zones={zones.map((zone) => ({ ...zone, id: zone.name }))}
              emptyLabel={t("chooseArea")}
              value={value.pickup_city}
              onChange={(event) => set("pickup_city", event.target.value)}
            />
          </Field>
        ) : (
          <Alert tone="error">
            <span className="flex flex-col items-start gap-2">
              {t("areasFailed")}
              <Button size="sm" variant="secondary" onClick={onReloadZones}>
                {app("retry")}
              </Button>
            </span>
          </Alert>
        )}
        <Field label={t("landmark")}>
          <Input
            value={value.pickup_landmark}
            dir="auto"
            maxLength={300}
            onChange={(event) => set("pickup_landmark", event.target.value)}
          />
        </Field>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-xs font-medium">{t("days")}</legend>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {DAYS.map((day) => (
              <Checkbox
                key={day}
                label={dayName(day)}
                checked={value.pickup_days.includes(day)}
                onChange={(event) =>
                  set(
                    "pickup_days",
                    event.target.checked
                      ? [...value.pickup_days, day].sort((a, b) => a - b)
                      : value.pickup_days.filter((other) => other !== day),
                  )
                }
              />
            ))}
          </div>
        </fieldset>
        <div className="grid grid-cols-2 gap-3">
          <Field label={t("from")}>
            <Input
              type="time"
              dir="ltr"
              value={value.pickup_from}
              onChange={(event) => set("pickup_from", event.target.value)}
            />
          </Field>
          <Field label={t("to")}>
            <Input
              type="time"
              dir="ltr"
              value={value.pickup_to}
              onChange={(event) => set("pickup_to", event.target.value)}
            />
          </Field>
        </div>
        <Field label={t("lead")}>
          <Input
            type="number"
            dir="ltr"
            min={0}
            max={72}
            value={Number.isNaN(value.lead_hours) ? "" : value.lead_hours}
            onChange={(event) => set("lead_hours", event.target.valueAsNumber)}
          />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("service")}>
            <Select
              value={value.service}
              onChange={(event) => set("service", event.target.value as ShopifySettings["service"])}
            >
              <option value="standard">{t("standard")}</option>
              <option value="express">{t("express")}</option>
            </Select>
          </Field>
          <Field label={t("parcel")}>
            <Select
              value={value.parcel_type}
              onChange={(event) =>
                set("parcel_type", event.target.value as ShopifySettings["parcel_type"])
              }
            >
              {PARCELS.map((parcel) => (
                <option key={parcel} value={parcel}>
                  {t(parcel)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <Field label={t("payment")}>
          <Select
            value={value.payment_mode}
            onChange={(event) =>
              set("payment_mode", event.target.value as ShopifySettings["payment_mode"])
            }
          >
            <option value="cashPickup">{t("cashPickup")}</option>
            <option value="account">{t("account")}</option>
          </Select>
        </Field>
        <Field label={t("weight")}>
          <Input
            type="number"
            dir="ltr"
            min={1}
            value={Number.isNaN(value.default_weight_g) ? "" : value.default_weight_g}
            onChange={(event) => set("default_weight_g", event.target.valueAsNumber)}
          />
        </Field>
        <Field label={t("codName")} hint={t("codHint")}>
          <Input
            value={value.cod_payment_name}
            maxLength={100}
            dir="auto"
            onChange={(event) => set("cod_payment_name", event.target.value)}
          />
        </Field>
        <div className="flex flex-col gap-1">
          <Checkbox
            label={t("automatic")}
            checked={value.automatic}
            onChange={(event) => set("automatic", event.target.checked)}
          />
          <p className="ps-7 text-2xs text-muted">{t("automaticHint")}</p>
        </div>
        <Checkbox
          label={t("notify")}
          checked={value.notify_customer}
          onChange={(event) => set("notify_customer", event.target.checked)}
        />
        {message ? (
          <div ref={messageRef}>
            <Alert tone={message.tone}>{message.text}</Alert>
          </div>
        ) : null}
        <Button type="submit" className="sm:self-start" disabled={sending}>
          {t("save")}
        </Button>
      </form>
    </Card>
  );
}
