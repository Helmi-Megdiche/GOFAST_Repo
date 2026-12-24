"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Field, Input, Select } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import {
  EMPTY_FILE,
  FILE_STATUSES,
  createStaffFile,
  fetchFileAccounts,
  fileBody,
  type FileForm,
  type StaffErrors,
  type StaffFileStatus,
} from "@/lib/staff";
import { useAccountRole } from "./labels";
import { HrDialog, SearchSelect, useErrorOf, useHrWrite } from "./shared";

/** The fields of a file. The names of the inputs are the API's: a date typed in part is found by them. */
export function FileFields({
  form,
  errors,
  departure,
  onChange,
}: {
  form: FileForm;
  errors: StaffErrors;
  /** The last day: on the file page only. */
  departure?: boolean;
  onChange: (next: Partial<FileForm>) => void;
}) {
  const t = useTranslations("backoffice.hr.form");
  const statuses = useTranslations("backoffice.hr.status");
  const role = useAccountRole();
  const rtl = useLocale() === "ar";
  const errorOf = useErrorOf(errors);
  return (
    <div className="grid min-w-0 items-start gap-4 sm:grid-cols-2">
      <Field label={t("name")} error={errorOf("full_name")} required>
        <Input
          name="full_name"
          dir="auto"
          maxLength={120}
          autoComplete="off"
          value={form.name}
          onChange={(e) => onChange({ name: e.target.value })}
        />
      </Field>
      <SearchSelect
        label={t("account")}
        hint={t("accountHint")}
        error={errorOf("account_id")}
        text={form.accountText}
        chosen={form.account !== null}
        search={fetchFileAccounts}
        // Names are isolated in the list by the component; the role stands apart.
        nameOf={(account) => account.name}
        detailOf={(account) => role(account.role)}
        onText={(accountText) => onChange({ accountText, account: null })}
        onChoose={(account) =>
          onChange({
            account,
            accountText: account.name,
            ...(form.name.trim() === "" ? { name: account.name } : {}),
          })
        }
      />
      <Field label={t("job")} error={errorOf("job")}>
        <Input
          name="job"
          dir="auto"
          maxLength={80}
          autoComplete="off"
          value={form.job}
          onChange={(e) => onChange({ job: e.target.value })}
        />
      </Field>
      <Field label={t("status")} error={errorOf("status")} required>
        <Select
          name="status"
          dir={rtl ? "rtl" : "ltr"}
          value={form.status}
          onChange={(e) => onChange({ status: e.target.value as StaffFileStatus | "" })}
        >
          <option value="">{t("statusChoose")}</option>
          {FILE_STATUSES.map((status) => (
            <option key={status} value={status}>
              {statuses(status)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t("hiredOn")} error={errorOf("hired_on")} required>
        <Input
          type="date"
          name="hired_on"
          dir="ltr"
          max="9999-12-31"
          value={form.hiredOn}
          onChange={(e) => onChange({ hiredOn: e.target.value })}
        />
      </Field>
      {departure ? (
        <Field label={t("leftOn")} error={errorOf("left_on")}>
          <Input
            type="date"
            name="left_on"
            dir="ltr"
            max="9999-12-31"
            value={form.leftOn}
            onChange={(e) => onChange({ leftOn: e.target.value })}
          />
        </Field>
      ) : null}
    </div>
  );
}

/** "Ajouter un dossier". Success opens the file. `onStale` reads the list again after an answer that may have changed it. */
export function CreateFileDialog({
  onStale,
  onClose,
}: {
  onStale: () => void;
  onClose: () => void;
}) {
  const t = useTranslations("backoffice.hr.form");
  const router = useRouter();
  const write = useHrWrite();
  const [form, setForm] = useState<FileForm>(EMPTY_FILE);
  const [leaving, setLeaving] = useState(false);

  const submit = async (incomplete: StaffErrors) => {
    const made = fileBody(form);
    if ("errors" in made || Object.keys(incomplete).length > 0) {
      write.setErrors({ ...("errors" in made ? made.errors : {}), ...incomplete });
      return;
    }
    const done = await write.run((client) => createStaffFile(client, made.body));
    // Busy until the file's page replaces this one: nothing can be sent twice.
    if (done) {
      setLeaving(true);
      router.push(`/rh/${done.item.id}`);
    }
  };

  return (
    <HrDialog
      title={t("createTitle")}
      submit={t("submit")}
      busy={write.busy || leaving}
      errors={write.errors}
      problem={write.problem}
      onSubmit={(incomplete) => void submit(incomplete)}
      onClose={() => {
        if (write.stale.current) onStale();
        onClose();
      }}
    >
      <FileFields
        form={form}
        errors={write.errors}
        onChange={(next) => {
          setForm((f) => ({ ...f, ...next }));
          write.clear();
        }}
      />
    </HrDialog>
  );
}
