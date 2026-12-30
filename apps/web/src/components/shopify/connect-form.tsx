"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, Card, Field, PasswordInput } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { ShopifyApiError, ShopifyUnavailableError } from "@/lib/shopify/api";

/** PRO-08: the merchant pastes an API key of their space, once. It is not kept in the page. */
export function ConnectForm({
  connect,
  onUnavailable,
}: {
  connect: (apiKey: string) => Promise<void>;
  onUnavailable: () => void;
}) {
  const t = useTranslations("shopifyApp");
  const [key, setKey] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending) return;
    const typed = key.trim();
    if (!typed) {
      setError(t("connect.empty"));
      input.current?.focus();
      return;
    }
    setSending(true);
    setError(null);
    try {
      await connect(typed);
    } catch (problem) {
      if (problem instanceof ShopifyUnavailableError) return onUnavailable();
      const status = problem instanceof ShopifyApiError ? problem.status : null;
      setError(
        status === 422 || status === 400
          ? t("connect.unknownKey")
          : status === 429
            ? t("connect.tooMany")
            : status === 401
              ? t("error.session")
              : status === null
                ? t("error.network")
                : t("error.failed"),
      );
      input.current?.focus();
    } finally {
      setSending(false);
    }
  }

  const keys = (chunks: ReactNode) => (
    <Link
      href="/pro/api"
      target="_blank"
      rel="noopener"
      className="font-semibold text-orange-dark underline"
    >
      {chunks}
    </Link>
  );

  return (
    <Card as="section" aria-labelledby="connect-title" className="flex flex-col gap-4">
      <h2 id="connect-title" className="text-h4">
        {t("connect.title")}
      </h2>
      <p className="text-sm">{t("connect.intro")}</p>
      <p className="text-sm text-muted">{t.rich("connect.how", { keys })}</p>
      <form className="flex flex-col items-stretch gap-3" onSubmit={submit} noValidate>
        <Field label={t("connect.key")} error={error ?? undefined} required>
          <PasswordInput
            ref={input}
            showLabel={t("connect.showKey")}
            hideLabel={t("connect.hideKey")}
            autoComplete="off"
            value={key}
            onChange={(event) => setKey(event.target.value)}
          />
        </Field>
        <Button type="submit" className="sm:self-start" disabled={sending}>
          {t("connect.submit")}
        </Button>
      </form>
    </Card>
  );
}
