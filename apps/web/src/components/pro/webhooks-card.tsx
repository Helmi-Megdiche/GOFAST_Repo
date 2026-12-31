"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  Alert,
  Badge,
  Button,
  Card,
  CardHeader,
  Dialog,
  Icon,
  Ltr,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { useLoader } from "@/components/account/use-loader";
import { DateTime } from "@/components/money";
import { webhooksPort } from "@/lib/data";
import type { Session } from "@/lib/data/session";
import type { CreatedWebhook, Webhook, WebhookEventType, WebhookInput } from "@/lib/data/webhooks";
import { attempt } from "./attempt";
import { LoadError, Loading } from "./load-state";
import { WebhookForm, type WebhookFormOutcome } from "./webhook-form";

/** The catalog key of each event, under `events`. */
const EVENT_KEYS = {
  "order.status_changed": "statusChanged",
  "order.weight_price_changed": "weightPriceChanged",
} as const satisfies Record<WebhookEventType, string>;

/**
 * P08 (PRO-07, EX13): the addresses the company's software is told at. Every member reads them; only
 * an admin adds and deletes. The page holds which form is open and the secret on screen.
 */
export function WebhooksCard({
  isAdmin,
  liveAllowed,
  creating,
  canAdd,
  onAdd,
  onClose,
  onCreated,
  onDeleted,
  onForbidden,
  onNeedsContract,
}: {
  isAdmin: boolean;
  /** R104: false until the contract is approved. */
  liveAllowed: boolean;
  creating: boolean;
  canAdd: boolean;
  onAdd: () => void;
  onClose: () => void;
  onCreated: (owner: string, created: CreatedWebhook) => void;
  onDeleted: (id: string) => void;
  onForbidden: () => void;
  /** The server says that the contract is not approved: the page asks again. */
  onNeedsContract: () => void;
}) {
  const t = useTranslations("webhooks");
  const tErrors = useTranslations("apiErrors");
  const locale = useLocale();
  const { state, reload } = useLoader(
    (current) =>
      webhooksPort()
        .listWebhooks(current)
        .then((webhooks) => ({ session: current, webhooks })),
    "webhooks",
  );
  const [deleting, setDeleting] = useState<Webhook | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const focusHeading = () => document.getElementById("webhooks-heading")?.focus();

  /** 403: the role changed elsewhere. */
  function refused() {
    onClose();
    setNotice(null);
    setProblem(tErrors("ACCESS_DENIED"));
    onForbidden();
  }

  async function create(current: Session, input: WebhookInput): Promise<WebhookFormOutcome> {
    const result = await attempt(locale, () => webhooksPort().createWebhook(current, input));
    if (result.status === "invalid") return "invalid";
    if (result.status === "urlNotAllowed") return "urlNotAllowed";
    if (result.status === "unavailable") return "unavailable";
    if (result.status === "contractRequired") {
      onNeedsContract();
      return "needsContract";
    }
    // The list may be behind: show what is there.
    if (result.status === "alreadyExists" || result.status === "tooManyWebhooks") {
      reload();
      return result.status === "alreadyExists" ? "alreadyExists" : "tooMany";
    }
    if (result.status === "forbidden") refused();
    else if (result.status !== "auth") {
      onClose();
      if (result.status === "ok") onCreated(current.userId, result.value);
      // The answer is lost and the webhook may exist: the list shows it. Never sent again from here.
      else setProblem(t("lost"));
      reload();
    }
    return "handled";
  }

  async function confirmDelete(current: Session) {
    if (!deleting) return;
    const { id } = deleting;
    setNotice(null);
    setProblem(null);
    const result = await attempt(locale, () => webhooksPort().deleteWebhook(current, id));
    if (result.status === "auth") return;
    if (result.status === "forbidden") return refused();
    if (result.status === "ok" || result.status === "notFound") {
      onDeleted(id);
      setNotice(t(result.status === "ok" ? "deleted" : "gone"));
    } else setProblem(t("deleteFailed"));
    reload();
    focusHeading();
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p role="status" className="text-sm font-medium text-success empty:hidden">
        {notice}
      </p>
      {problem ? <Alert tone="error">{problem}</Alert> : null}
      {isAdmin && creating && state.status === "ready" ? (
        <WebhookForm
          liveAllowed={liveAllowed}
          onSave={(input) => create(state.data.session, input)}
          onCancel={onClose}
        />
      ) : null}
      <Card flush as="section" aria-labelledby="webhooks-heading">
        <CardHeader className="flex-wrap">
          <h2 id="webhooks-heading" tabIndex={-1} className="text-h4 outline-none">
            {t("heading")}
          </h2>
          {isAdmin && canAdd && state.status === "ready" ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t("addLabel")}
              onClick={() => {
                setNotice(null);
                setProblem(null);
                onAdd();
              }}
            >
              <Icon name="plus" size="sm" />
              {t("add")}
            </Button>
          ) : null}
        </CardHeader>
        <p className="px-5 pt-4 text-sm text-muted">{t("text")}</p>
        {isAdmin ? null : <p className="px-5 pt-2 text-sm text-muted">{t("adminOnly")}</p>}
        {state.status === "loading" ? (
          <div className="p-5">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : state.status === "error" ? (
          <div className="p-5">
            <LoadError title={t("error.title")} retry={t("error.retry")} onRetry={reload} />
          </div>
        ) : (
          <WebhookList webhooks={state.data.webhooks} isAdmin={isAdmin} onDelete={setDeleting} />
        )}
      </Card>

      {state.status === "ready" ? (
        <Dialog
          open={deleting !== null}
          onClose={() => setDeleting(null)}
          title={t("deleteDialog.title")}
          actions={
            <>
              <Button type="submit" variant="ghost" autoFocus>
                {t("deleteDialog.keep")}
              </Button>
              <Button
                type="submit"
                variant="danger"
                onClick={() => confirmDelete(state.data.session)}
              >
                {t("deleteDialog.confirm")}
              </Button>
            </>
          }
        >
          <p>{t("deleteDialog.text")}</p>
          <p className="mt-2">
            <Ltr mono className="break-all">
              {deleting?.url}
            </Ltr>
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}

/** The words say what happened; the colour and the icon only repeat it. */
function LastSend({ delivery }: { delivery: Webhook["lastDelivery"] }) {
  const t = useTranslations("webhooks.lastSend");
  if (!delivery) return <span className="text-muted">{t("never")}</span>;
  const { ok, status, at } = delivery;
  return (
    <span className="flex flex-col items-end gap-1 @cards:items-start">
      <Badge tone={ok ? "success" : "danger"} icon={ok ? "check" : "warn"}>
        {/* One child: the badge spaces its children apart. */}
        <span>
          {status === null
            ? t("noAnswer")
            : t.rich(ok ? "ok" : "failed", { status: () => <Ltr>{status}</Ltr> })}
        </span>
      </Badge>
      <span className="text-2xs text-muted">
        <DateTime value={at} />
      </span>
    </span>
  );
}

function WebhookList({
  webhooks,
  isAdmin,
  onDelete,
}: {
  webhooks: Webhook[];
  isAdmin: boolean;
  onDelete: (webhook: Webhook) => void;
}) {
  const t = useTranslations("webhooks");
  const tModes = useTranslations("apiKeys.modes");
  if (webhooks.length === 0) return <p className="p-5 text-muted">{t("empty")}</p>;
  return (
    <div className="mt-4 border-t border-line max-sm:p-3">
      <Table stacked label={t("heading")} caption={t("heading")}>
        <THead>
          <Tr>
            <Th>{t("columns.url")}</Th>
            <Th>{t("columns.mode")}</Th>
            <Th>{t("columns.event")}</Th>
            <Th>{t("columns.lastSend")}</Th>
            {isAdmin ? (
              <Th>
                <span className="sr-only">{t("columns.actions")}</span>
              </Th>
            ) : null}
          </Tr>
        </THead>
        <TBody>
          {webhooks.map((webhook) => (
            <Tr key={webhook.id}>
              <Td label={t("columns.url")} className="[&>span:first-child]:shrink-0">
                <Ltr mono className="min-w-0 break-all">
                  {webhook.url}
                </Ltr>
              </Td>
              <Td label={t("columns.mode")}>
                <Badge tone={webhook.mode === "live" ? "success" : "info"}>
                  {tModes(webhook.mode)}
                </Badge>
              </Td>
              <Td label={t("columns.event")} className="[&>span:first-child]:shrink-0">
                <span className="flex min-w-0 flex-col gap-1">
                  {webhook.events.map((event) => (
                    <span key={event} className="flex min-w-0 flex-col">
                      <span>{t(`events.${EVENT_KEYS[event]}`)}</span>
                      <Ltr mono className="text-2xs whitespace-nowrap text-muted">
                        {event}
                      </Ltr>
                    </span>
                  ))}
                </span>
              </Td>
              <Td label={t("columns.lastSend")} className="[&>span:first-child]:shrink-0">
                <LastSend delivery={webhook.lastDelivery} />
              </Td>
              {isAdmin ? (
                <Td alignEnd>
                  <span className="ms-auto">
                    <Button
                      size="sm"
                      variant="danger"
                      aria-label={t("deleteLabel", { url: webhook.url })}
                      onClick={() => onDelete(webhook)}
                    >
                      {t("delete")}
                    </Button>
                  </span>
                </Td>
              ) : null}
            </Tr>
          ))}
        </TBody>
      </Table>
    </div>
  );
}
