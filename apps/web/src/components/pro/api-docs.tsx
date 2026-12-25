"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { API_SAMPLES } from "./api-doc-samples";

/** name, required, key of its meaning. */
const FIELDS = [
  ["service", true, "service"],
  ["parcel_type", true, "parcelType"],
  ["parcels", true, "parcels"],
  ["parcels[].weight_g", true, "weight"],
  ["parcels[].cod_millimes", false, "cod"],
  ["content", true, "content"],
  ["fragile", false, "fragile"],
  ["reference", false, "reference"],
  ["payment_mode", true, "paymentMode"],
  ["pickup.address", true, "pickupAddress"],
  ["pickup.landmark", false, "landmark"],
  ["pickup.city", true, "city"],
  ["pickup.start_at", true, "slot"],
  ["pickup.end_at", true, "slot"],
  ["recipient.name", true, "recipientName"],
  ["recipient.phone", true, "phone"],
  ["recipient.address", true, "recipientAddress"],
  ["recipient.landmark", false, "landmark"],
  ["recipient.city", true, "city"],
  ["recipient.instructions", false, "instructions"],
  ["accepted_total_millimes", false, "acceptedTotal"],
  ["accepted_retry_fee_millimes", false, "acceptedRetryFee"],
  ["accepted_return_fee_millimes", false, "acceptedReturnFee"],
  ["accepted_travel_fee_millimes", false, "acceptedTravelFee"],
] as const;

const ERRORS = ["400", "401", "404", "409", "422", "429"] as const;
const LIMITS = ["rate", "wrongKeys", "keys", "test"] as const;
const WEBHOOK_RULES = ["ruleRaw", "ruleCompare", "ruleSeveral", "ruleTime"] as const;
const STANDARD_WEBHOOKS = "https://www.standardwebhooks.com";

const code = (chunks: ReactNode) => (
  <code dir="ltr" className="text-code break-words">
    {chunks}
  </code>
);

const subscribe = () => () => {};

export function ApiDocs({ siteUrl }: { siteUrl: string }) {
  const t = useTranslations("apiDocs");
  // The address the reader is on; the configured one in the server HTML.
  const origin = useSyncExternalStore(
    subscribe,
    () => window.location.origin,
    () => siteUrl,
  );
  const base = `${origin.replace(/\/+$/, "")}/v1`;
  const sample = (name: keyof typeof API_SAMPLES) => (
    <pre
      dir="ltr"
      role="region"
      aria-label={t(`samples.${name}`)}
      // Focusable so a keyboard user can scroll a long line.
      tabIndex={0}
      className="max-w-full overflow-x-auto rounded-md border border-line bg-fill-subtle p-3 text-start text-code text-ink"
    >
      <code>{API_SAMPLES[name].replaceAll("{base}", base)}</code>
    </pre>
  );
  const section = (title: string, children: ReactNode) => (
    <Card as="section" className="flex min-w-0 flex-col gap-3">
      <h2 className="text-h4">{title}</h2>
      {children}
    </Card>
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {section(
        t("base.title"),
        <>
          <p>{t("base.text")}</p>
          {sample("base")}
        </>,
      )}
      {section(
        t("auth.title"),
        <>
          <p>{t("auth.text")}</p>
          {sample("header")}
        </>,
      )}
      {section(
        t("modes.title"),
        <>
          <p>{t.rich("modes.test", { code })}</p>
          <p>{t.rich("modes.live", { code })}</p>
        </>,
      )}
      {section(
        t("create.title"),
        <>
          <p>{t("create.text")}</p>
          {sample("create")}
          <p className="text-sm text-muted">{t("create.note")}</p>
          <p>{t.rich("create.fees", { code })}</p>
          <p>{t.rich("create.answer", { code })}</p>
        </>,
      )}
      {section(
        t("fields.title"),
        <Table stacked label={t("fields.title")} caption={t("fields.title")}>
          <THead>
            <Tr>
              <Th>{t("fields.field")}</Th>
              <Th>{t("fields.required")}</Th>
              <Th>{t("fields.meaning")}</Th>
            </Tr>
          </THead>
          <TBody>
            {FIELDS.map(([name, required, meaning]) => (
              <Tr key={name}>
                <Td label={t("fields.field")}>
                  <Ltr mono className="min-w-0 break-all lg:whitespace-nowrap">
                    {name}
                  </Ltr>
                </Td>
                <Td label={t("fields.required")}>{t(required ? "fields.yes" : "fields.no")}</Td>
                <Td label={t("fields.meaning")}>
                  <span className="min-w-0">{t.rich(`fields.${meaning}`, { code })}</span>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>,
      )}
      {section(t("idempotency.title"), <p>{t.rich("idempotency.text", { code })}</p>)}
      {section(
        t("read.title"),
        <>
          <p>{t.rich("read.text", { code })}</p>
          <p>{t.rich("read.reference", { code })}</p>
          {sample("read")}
        </>,
      )}
      {section(
        t("weighed.title"),
        <>
          <p>{t.rich("weighed.text", { code })}</p>
          <p>{t.rich("weighed.answer", { code })}</p>
          {sample("weightPrice")}
          <p>{t.rich("weighed.refusals", { code })}</p>
        </>,
      )}
      {section(
        t("errors.title"),
        <>
          <p>{t.rich("errors.text", { code })}</p>
          <Table stacked label={t("errors.title")} caption={t("errors.title")}>
            <THead>
              <Tr>
                <Th>{t("errors.status")}</Th>
                <Th>{t("errors.meaning")}</Th>
              </Tr>
            </THead>
            <TBody>
              {ERRORS.map((status) => (
                <Tr key={status}>
                  <Td label={t("errors.status")}>
                    <Ltr mono>{status}</Ltr>
                  </Td>
                  <Td label={t("errors.meaning")}>
                    <span className="min-w-0">{t.rich(`errors.s${status}`, { code })}</span>
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        </>,
      )}
      {section(
        t("limits.title"),
        <ul className="list-disc ps-5">
          {LIMITS.map((limit) => (
            <li key={limit}>{t(`limits.${limit}`)}</li>
          ))}
        </ul>,
      )}
      {section(
        t("webhooks.title"),
        <>
          <p>{t("webhooks.intro")}</p>
          <p>{t.rich("webhooks.body", { code })}</p>
          {sample("webhookBody")}
          <p>{t.rich("webhooks.weighed", { code })}</p>
          {sample("webhookPriceBody")}
          <p>{t.rich("webhooks.headers", { code })}</p>
          <h3 className="font-semibold">{t("webhooks.verifyTitle")}</h3>
          <p>{t.rich("webhooks.verify", { code })}</p>
          <ul className="list-disc ps-5">
            {WEBHOOK_RULES.map((rule) => (
              <li key={rule}>{t(`webhooks.${rule}`)}</li>
            ))}
          </ul>
          <p>
            {t.rich("webhooks.standard", {
              link: (chunks) => (
                <a
                  href={STANDARD_WEBHOOKS}
                  target="_blank"
                  rel="noreferrer"
                  dir="ltr"
                  className="font-semibold text-orange-dark underline"
                >
                  {chunks}
                </a>
              ),
            })}
          </p>
          {sample("verifyNode")}
          {sample("verifyPhp")}
          <h3 className="font-semibold">{t("webhooks.answerTitle")}</h3>
          <p>{t("webhooks.answer")}</p>
          <p>{t.rich("webhooks.once", { code })}</p>
          <p>{t("webhooks.retries")}</p>
          <p>{t("webhooks.order")}</p>
          <p>{t.rich("webhooks.address", { code })}</p>
          <p>{t("webhooks.noAnswer")}</p>
          <h3 className="font-semibold">{t("webhooks.manageTitle")}</h3>
          <p>{t.rich("webhooks.manage", { code })}</p>
          {sample("webhookManage")}
          <p>{t("webhooks.try")}</p>
        </>,
      )}
    </div>
  );
}
