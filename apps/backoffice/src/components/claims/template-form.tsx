"use client";

import { useEffect, useId, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { CLAIM_MESSAGE_MAX_CHARS, CLAIM_TEMPLATE_TITLE_MAX_CHARS } from "@fastgo/domain";
import { Alert, Button, Card, Field, Input, Textarea } from "@fastgo/ui";
import { createTemplate, updateTemplate, type ClaimRefusal, type Template } from "@/lib/claims";
import { StepFields } from "../step-fields";
import { useCreateStepWith } from "../use-step";
import { useClaimStep } from "./shared";

/** French is required; an empty Arabic or English text is stored as none (the answer then offers the French one). */
export function TemplateForm({
  template,
  onSaved,
  onCancel,
  onHeld,
}: {
  template: Template | null;
  onSaved: () => void;
  /** `lost`: the template may have been created. */
  onCancel: (lost: boolean) => void;
  /** The new template is being sent, or may have been created: the form has to stay. */
  onHeld?: (held: boolean) => void;
}) {
  const t = useTranslations("backoffice.claims.templates");
  const [title, setTitle] = useState(template?.title ?? "");
  const [fr, setFr] = useState(template?.body_fr ?? "");
  const [ar, setAr] = useState(template?.body_ar ?? "");
  const [en, setEn] = useState(template?.body_en ?? "");
  const [checked, setChecked] = useState(false);
  const refusals = useTranslations("backoffice.claims.errors");
  const create = useCreateStepWith<Template, ClaimRefusal>((refusal) => refusals(refusal));
  const update = useClaimStep<Template>();
  const { busy, error, run } = template ? update : create;
  // A change is never made twice: its values stay free.
  const unsure = !template && create.unsure;
  const send = useId();
  const held = !template && (busy || unsure);
  useEffect(() => {
    if (!held) return;
    onHeld?.(true);
    return () => onHeld?.(false);
  }, [held, onHeld]);
  async function save(event: FormEvent) {
    event.preventDefault();
    setChecked(true);
    if (!title.trim() || !fr.trim()) return;
    const body = {
      title: title.trim(),
      body_fr: fr,
      body_ar: ar.trim() ? ar : null,
      body_en: en.trim() ? en : null,
    };
    const saved = await run(JSON.stringify(body), (client, key) =>
      template ? updateTemplate(client, template.id, body) : createTemplate(client, body, key),
    );
    if (saved) onSaved();
  }
  return (
    <Card as="form" noValidate onSubmit={save} className="flex flex-col gap-3">
      <h2 className="text-h4">{t(template ? "editTitle" : "new")}</h2>
      <StepFields step={{ busy, unsure }} send={send} className="flex flex-col gap-3">
        <Field label={t("name")} error={checked && !title.trim() ? t("nameRequired") : undefined}>
          <Input
            dir="auto"
            maxLength={CLAIM_TEMPLATE_TITLE_MAX_CHARS}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </Field>
        <Field label={t("bodyFr")} error={checked && !fr.trim() ? t("bodyRequired") : undefined}>
          <Textarea
            lang="fr"
            dir="ltr"
            maxLength={CLAIM_MESSAGE_MAX_CHARS}
            value={fr}
            onChange={(e) => setFr(e.target.value)}
          />
        </Field>
        <Field label={t("bodyAr")}>
          <Textarea
            lang="ar"
            dir="rtl"
            maxLength={CLAIM_MESSAGE_MAX_CHARS}
            value={ar}
            onChange={(e) => setAr(e.target.value)}
          />
        </Field>
        <Field label={t("bodyEn")}>
          <Textarea
            lang="en"
            dir="ltr"
            maxLength={CLAIM_MESSAGE_MAX_CHARS}
            value={en}
            onChange={(e) => setEn(e.target.value)}
          />
        </Field>
      </StepFields>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <div className="flex flex-wrap justify-end gap-3">
        <Button variant="secondary" onClick={() => onCancel(unsure)} disabled={busy}>
          {t("cancel")}
        </Button>
        <Button id={send} type="submit" disabled={busy} aria-busy={busy}>
          {t("save")}
        </Button>
      </div>
    </Card>
  );
}
