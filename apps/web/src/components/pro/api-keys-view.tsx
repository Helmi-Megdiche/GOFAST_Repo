"use client";

import { useEffect, useState } from "react";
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
import { apiKeysPort, merchantPort, sharedAuthPort } from "@/lib/data";
import type { ApiKey, ApiKeyInput, CreatedApiKey } from "@/lib/data/api-keys";
import type { Session } from "@/lib/data/session";
import type { CreatedWebhook } from "@/lib/data/webhooks";
import { useSession } from "@/lib/data/use-session";
import { ApiKeyForm, type ApiKeyFormOutcome } from "./api-key-form";
import { SecretOnce } from "./secret-once";
import { TestOrdersCard } from "./api-test-orders";
import { attempt } from "./attempt";
import { ContractNotice } from "./contract-notice";
import { ShopConnectCards } from "./shop-connect-cards";
import { LoadError, Loading } from "./load-state";
import { WebhooksCard } from "./webhooks-card";

/** The secret on screen: one at a time, of a key or of a webhook. */
type Shown = { owner: string } & (
  { kind: "key"; created: CreatedApiKey } | { kind: "webhook"; created: CreatedWebhook }
);

/**
 * P08 (PRO-07, EX13): the keys and webhooks of the company. Every member reads them; only an admin
 * adds, revokes and deletes. A new secret is held here, above the lists, so that a list that fails
 * to reload cannot take it off the screen. Leaving the page drops it.
 */
export function ApiKeysView() {
  const t = useTranslations("apiKeys");
  const tErrors = useTranslations("apiErrors");
  const tWebhooks = useTranslations("webhooks");
  const locale = useLocale();
  const session = useSession();
  const isAdmin = session?.role === "admin";
  const { state, reload } = useLoader(
    (current) =>
      apiKeysPort()
        .listKeys(current)
        .then((keys) => ({ session: current, keys })),
    "api-keys",
  );
  // R104: live keys and webhooks need the approved contract. Not known: nothing is said, the server decides.
  const contract = useLoader((current) => merchantPort().accountAllowed(current), "api-contract");
  const liveAllowed = contract.state.status !== "ready" || contract.state.data;
  // One form at a time, and none while a secret is shown: a second answer would replace the first.
  const [creating, setCreating] = useState<"key" | "webhook" | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const focusTitle = () => document.getElementById("api-title")?.focus();
  // Never under another person's session (signed in again in another tab).
  const secret = shown && shown.owner === session?.userId ? shown : null;

  // A page kept by the browser for "back" must not come back with the secret on it.
  useEffect(() => {
    const drop = () => setShown(null);
    window.addEventListener("pagehide", drop);
    return () => window.removeEventListener("pagehide", drop);
  }, []);

  function clearMessages() {
    setNotice(null);
    setProblem(null);
  }

  /** 403: the role changed elsewhere. Ask who we are again, so the write buttons go. */
  const askWhoWeAre = () => void sharedAuthPort().refreshSession().then(reload);

  function refused() {
    setCreating(null);
    setNotice(null);
    setProblem(tErrors("ACCESS_DENIED"));
    askWhoWeAre();
  }

  function done(titleId: string) {
    setShown(null);
    document.getElementById(titleId)?.focus();
  }

  async function create(current: Session, input: ApiKeyInput): Promise<ApiKeyFormOutcome> {
    const result = await attempt(locale, () => apiKeysPort().createKey(current, input));
    if (result.status === "invalid") return "nameRefused";
    if (result.status === "tooManyKeys") {
      reload();
      return "tooMany";
    }
    if (result.status === "contractRequired") {
      contract.reload();
      return "needsContract";
    }
    if (result.status === "forbidden") refused();
    else if (result.status !== "auth") {
      setCreating(null);
      if (result.status === "ok") {
        setShown({ owner: current.userId, kind: "key", created: result.value });
      }
      // The answer is lost and the key may exist: the list shows it. Never sent again from here.
      else setProblem(t("lost"));
      reload();
    }
    return "handled";
  }

  async function confirmRevoke(current: Session) {
    if (!revoking) return;
    const { id } = revoking;
    clearMessages();
    const result = await attempt(locale, () => apiKeysPort().revokeKey(current, id));
    if (result.status === "auth") return;
    if (result.status === "forbidden") return refused();
    if (result.status === "ok" || result.status === "notFound") {
      if (secret?.kind === "key" && secret.created.key.id === id) setShown(null);
      setNotice(t(result.status === "ok" ? "revoked" : "gone"));
    } else setProblem(t("revokeFailed"));
    reload();
    focusTitle();
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p role="status" className="text-sm font-medium text-success empty:hidden">
        {notice}
      </p>
      {problem ? <Alert tone="error">{problem}</Alert> : null}
      {secret?.kind === "key" ? (
        <SecretOnce
          key={secret.created.key.id}
          secret={secret.created.secret}
          texts={{
            title: t.rich("secret.title", { name: () => <bdi>{secret.created.key.name}</bdi> }),
            label: t("secret.label"),
            copy: t("secret.copy"),
            copied: t("secret.copied"),
            copyFailed: t("secret.copyFailed"),
            warning: t("secret.warning"),
            done: t("secret.done"),
            leave: t("secret.leave"),
          }}
          onDone={() => done("api-title")}
        />
      ) : secret ? (
        <SecretOnce
          key={secret.created.webhook.id}
          secret={secret.created.secret}
          texts={{
            title: tWebhooks("secret.title"),
            label: tWebhooks("secret.label"),
            copy: tWebhooks("secret.copy"),
            copied: tWebhooks("secret.copied"),
            copyFailed: tWebhooks("secret.copyFailed"),
            warning: tWebhooks("secret.warning"),
            done: tWebhooks("secret.done"),
            leave: tWebhooks("secret.leave"),
          }}
          onDone={() => done("webhooks-heading")}
        />
      ) : null}

      {liveAllowed ? null : (
        <ContractNotice title={t("contract.title")}>{t("contract.text")}</ContractNotice>
      )}

      <ShopConnectCards />

      {state.status === "loading" ? (
        <Loading>{t("loading")}</Loading>
      ) : state.status === "error" ? (
        <LoadError title={t("error.title")} retry={t("error.retry")} onRetry={reload} />
      ) : (
        <>
          {isAdmin && creating === "key" ? (
            <ApiKeyForm
              liveAllowed={liveAllowed}
              onSave={(input) => create(state.data.session, input)}
              onCancel={() => setCreating(null)}
            />
          ) : null}
          <Card flush as="section" aria-labelledby="api-keys-heading">
            <CardHeader className="flex-wrap">
              <h2 id="api-keys-heading" className="text-h4">
                {t("heading")}
              </h2>
              {isAdmin && creating === null && !secret ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    clearMessages();
                    setCreating("key");
                  }}
                >
                  <Icon name="plus" size="sm" />
                  {t("create")}
                </Button>
              ) : null}
            </CardHeader>
            {isAdmin ? null : <p className="px-5 pt-4 text-sm text-muted">{t("adminOnly")}</p>}
            <KeyList
              keys={state.data.keys}
              isAdmin={isAdmin}
              onRevoke={(key) => setRevoking(key)}
            />
            <p className="border-t border-line px-5 py-3 text-xs text-muted">{t("leaveNote")}</p>
          </Card>

          <Dialog
            open={revoking !== null}
            onClose={() => setRevoking(null)}
            title={t("revokeDialog.title")}
            actions={
              <>
                <Button type="submit" variant="ghost" autoFocus>
                  {t("revokeDialog.keep")}
                </Button>
                <Button
                  type="submit"
                  variant="danger"
                  onClick={() => confirmRevoke(state.data.session)}
                >
                  {t("revokeDialog.confirm")}
                </Button>
              </>
            }
          >
            <p className="break-words">
              {t.rich("revokeDialog.text", { name: () => <bdi>{revoking?.name}</bdi> })}
            </p>
          </Dialog>
        </>
      )}

      <WebhooksCard
        isAdmin={isAdmin}
        liveAllowed={liveAllowed}
        creating={creating === "webhook"}
        canAdd={creating === null && !secret}
        onAdd={() => {
          clearMessages();
          setCreating("webhook");
        }}
        onClose={() => setCreating(null)}
        onCreated={(owner, created) => setShown({ owner, kind: "webhook", created })}
        onDeleted={(id) => {
          if (secret?.kind === "webhook" && secret.created.webhook.id === id) setShown(null);
        }}
        onForbidden={askWhoWeAre}
        onNeedsContract={contract.reload}
      />

      <TestOrdersCard />
    </div>
  );
}

function KeyList({
  keys,
  isAdmin,
  onRevoke,
}: {
  keys: ApiKey[];
  isAdmin: boolean;
  onRevoke: (key: ApiKey) => void;
}) {
  const t = useTranslations("apiKeys");
  if (keys.length === 0) return <p className="p-5 text-muted">{t("empty")}</p>;
  return (
    <div className="max-sm:p-3">
      <Table stacked label={t("heading")} caption={t("heading")}>
        <THead>
          <Tr>
            <Th>{t("columns.name")}</Th>
            <Th>{t("columns.mode")}</Th>
            <Th>{t("columns.key")}</Th>
            <Th>{t("columns.created")}</Th>
            <Th>{t("columns.lastUsed")}</Th>
            {isAdmin ? (
              <Th>
                <span className="sr-only">{t("columns.actions")}</span>
              </Th>
            ) : null}
          </Tr>
        </THead>
        <TBody>
          {keys.map((key) => (
            <Tr key={key.id} className={key.revokedAt ? "text-muted" : undefined}>
              <Td label={t("columns.name")}>
                <span className="flex min-w-0 flex-col">
                  <bdi className="break-words">{key.name}</bdi>
                  {key.revokedAt ? (
                    <span className="text-2xs">
                      {t.rich("revokedOn", {
                        date: () => <DateTime value={key.revokedAt!} style="mediumDate" />,
                      })}
                    </span>
                  ) : null}
                </span>
              </Td>
              <Td label={t("columns.mode")}>
                <Badge tone={key.revokedAt ? "neutral" : key.mode === "live" ? "success" : "info"}>
                  {t(`modes.${key.mode}`)}
                </Badge>
              </Td>
              <Td label={t("columns.key")}>
                <Ltr mono className="whitespace-nowrap">
                  {`fg_${key.mode}_••••••${key.last4}`}
                </Ltr>
              </Td>
              <Td label={t("columns.created")}>
                <DateTime value={key.createdAt} style="mediumDate" />
              </Td>
              {/* A long date: the card's column name stays on one line and the date wraps. */}
              <Td label={t("columns.lastUsed")} className="[&>span:first-child]:shrink-0">
                {key.lastUsedAt ? <DateTime value={key.lastUsedAt} /> : t("neverUsed")}
              </Td>
              {isAdmin ? (
                // A revoked key has no action: its card drops the empty cell.
                <Td
                  alignEnd
                  className={
                    key.revokedAt ? "group-data-stacked/table:@max-cards:hidden!" : undefined
                  }
                >
                  {key.revokedAt ? null : (
                    <span className="ms-auto">
                      <Button
                        size="sm"
                        variant="danger"
                        aria-label={t("revokeLabel", { name: key.name })}
                        onClick={() => onRevoke(key)}
                      >
                        {t("revoke")}
                      </Button>
                    </span>
                  )}
                </Td>
              ) : null}
            </Tr>
          ))}
        </TBody>
      </Table>
    </div>
  );
}
