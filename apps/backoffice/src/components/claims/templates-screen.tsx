"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, PageHeader } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canManageTemplates, fetchTemplates, updateTemplate, type Template } from "@/lib/claims";
import { useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useClaimStep } from "./shared";
import { TemplateForm } from "./template-form";

/** BO-12: GOFAST's reply templates. A template is retired, never deleted. */
export function TemplatesScreen() {
  const role = useRole();
  return role && canManageTemplates(role) ? <Templates /> : <ForbiddenPage />;
}

function Templates() {
  const t = useTranslations("backoffice.claims");
  const { answer, reload, refresh } = useRead(fetchTemplates, "claim template list");
  // "new", the id of the template being changed, or nothing.
  const [editing, setEditing] = useState<string | null>(null);
  /** The form of a new template cannot be replaced: "Annuler" reads the list. */
  const [held, setHeld] = useState(false);
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const saved = () => {
    setEditing(null);
    refresh();
  };
  return (
    <>
      <Link href="/reclamations" className="self-start text-sm font-semibold text-orange-dark">
        {t("back")}
      </Link>
      <PageHeader
        title={t("templates.title")}
        actions={
          <Button data-new-template onClick={() => setEditing("new")}>
            {t("templates.new")}
          </Button>
        }
      />
      {editing === "new" ? (
        <TemplateForm
          template={null}
          onHeld={setHeld}
          onSaved={saved}
          onCancel={(lost) => {
            setEditing(null);
            if (lost) reload();
          }}
        />
      ) : null}
      {answer === null ? (
        <Loading>{t("templates.loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("templates.error")} retry={t("retry")} onRetry={reload} />
      ) : answer.item.length === 0 ? (
        <Card>
          <p className="text-muted">{t("templates.empty")}</p>
        </Card>
      ) : (
        <ul className="flex flex-col gap-3">
          {answer.item.map((template) => (
            <li key={template.id} data-template={template.id}>
              {editing === template.id ? (
                <TemplateForm
                  template={template}
                  onSaved={saved}
                  onCancel={() => setEditing(null)}
                />
              ) : (
                <TemplateRow
                  template={template}
                  editable={!held}
                  onEdit={() => setEditing(template.id)}
                  onChanged={refresh}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function TemplateRow({
  template,
  editable,
  onEdit,
  onChanged,
}: {
  template: Template;
  editable: boolean;
  onEdit: () => void;
  onChanged: () => void;
}) {
  const t = useTranslations("backoffice.claims.templates");
  const { busy, error, run } = useClaimStep<Template>();
  const { title, active } = template;
  async function toggle() {
    const done = await run(`${template.id}:${!active}`, (client) =>
      updateTemplate(client, template.id, { active: !active }),
    );
    if (done) onChanged();
  }
  return (
    <Card className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex flex-wrap items-center gap-2 text-h4">
          <bdi>{title}</bdi>
          {active ? null : <Badge>{t("retired")}</Badge>}
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            aria-label={t("editOf", { title })}
            disabled={!editable}
            onClick={onEdit}
          >
            {t("edit")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            aria-label={t(active ? "retireOf" : "restoreOf", { title })}
            onClick={() => void toggle()}
          >
            {t(active ? "retire" : "restore")}
          </Button>
        </div>
      </div>
      <p dir="auto" className="text-sm break-words whitespace-pre-wrap text-muted">
        {template.body_fr}
      </p>
      {error ? <Alert tone="error">{error}</Alert> : null}
    </Card>
  );
}
