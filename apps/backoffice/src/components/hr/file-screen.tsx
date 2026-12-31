"use client";

import { useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, Icon, KeyValue, PageHeader } from "@fastgo/ui";
import { readableKinds, rightOf, isBackofficeRole } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import { canOpen, type ShellRole } from "@/lib/nav";
import {
  fetchStaffFile,
  fileChange,
  formFromFile,
  movedForm,
  hrSearch,
  updateStaffFile,
  writesHr,
  type FileForm,
  type StaffFile,
} from "@/lib/staff";
import { Notice } from "../fleet/parts";
import { DateOnly, Name, useIsolated } from "../format";
import { LINK } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { FileFields } from "./file-form";
import { useHrRole } from "./hr-screen";
import { useAccountRole } from "./labels";
import { Leaves } from "./leaves-tab";
import { ProblemAlert, incompleteInputs, useFocusFirstError, useHrWrite } from "./shared";

/** A26, one file (GES-06, DR36): the person, their leaves, and the way to their clockings and documents. */
export function FileScreen({ id }: { id: string }) {
  const role = useHrRole();
  return role ? <OneFile id={id} role={role} /> : <ForbiddenPage />;
}

function OneFile({ id, role }: { id: string; role: ShellRole }) {
  const t = useTranslations("backoffice.hr");
  const { answer, reload, refresh } = useRead((client) => fetchStaffFile(client, id), id);
  return (
    <>
      <Link href="/rh" className="text-sm font-semibold text-orange-dark">
        {t("file.back")}
      </Link>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status === "forbidden" ? (
        <ForbiddenPage />
      ) : answer.status === "notFound" ? (
        <>
          <PageHeader title={t("file.notFoundTitle")} />
          <Card>
            <p className="text-muted">{t("file.notFoundText")}</p>
          </Card>
        </>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <Found file={answer.item} role={role} onRead={refresh} />
      )}
    </>
  );
}

function Found({ file, role, onRead }: { file: StaffFile; role: ShellRole; onRead: () => void }) {
  const isolated = useIsolated();
  const t = useTranslations("backoffice.hr");
  const accountRole = useAccountRole();
  const writes = writesHr(role);
  const [addingLeave, setAddingLeave] = useState(false);
  const [said, setSaid] = useState({ text: "", seq: 0 });
  const documents = readableKinds(role).includes("staff_document");
  // The driver page is for those who read the drivers (DR19): not RH.
  const driver =
    file.account?.role === "driver" &&
    isBackofficeRole(role) &&
    rightOf(role, "DR19") !== "–" &&
    canOpen(role, "livreurs")
      ? file.account.id
      : null;
  const date = (value: string) => <DateOnly value={value} style="mediumDate" />;

  return (
    <>
      <PageHeader
        title={isolated(file.full_name)}
        className="[&_h1]:[unicode-bidi:plaintext]"
        actions={
          <Badge tone={file.present ? "success" : "neutral"}>
            {t(file.present ? "file.present" : "file.left")}
          </Badge>
        }
      />
      <Notice text={said.text} seq={said.seq} />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card as="section" aria-labelledby="identity-title" className="flex flex-col gap-3">
          <h2 id="identity-title" className="text-h4">
            {t("file.identity")}
          </h2>
          <KeyValue
            items={[
              { term: t("employees.columns.name"), value: <Name>{file.full_name}</Name> },
              {
                term: t("file.account"),
                value: file.account ? (
                  <span>
                    <Name>{file.account.name}</Name> · {accountRole(file.account.role)}
                  </span>
                ) : (
                  t("noAccount")
                ),
              },
              {
                term: t("employees.columns.job"),
                value: file.job ? <bdi>{file.job}</bdi> : t("none"),
              },
              { term: t("employees.columns.status"), value: t(`status.${file.status}`) },
              { term: t("employees.columns.hiredOn"), value: date(file.hired_on) },
              {
                term: t("employees.columns.leftOn"),
                value: file.left_on ? date(file.left_on) : t("none"),
              },
            ]}
          />
        </Card>
        <Card
          as="section"
          aria-labelledby="links-title"
          className="flex flex-col items-start gap-3"
        >
          <h2 id="links-title" className="text-h4">
            {t("file.links")}
          </h2>
          <Link href={`/rh?${hrSearch("pointage", undefined, file.id)}`} className={LINK}>
            {t("file.clockings")}
          </Link>
          {documents ? (
            <Link href={`/documents?vue=rh&personne=${file.id}`} className={LINK}>
              {t("file.documents")}
            </Link>
          ) : null}
          {driver ? (
            <Link href={`/livreurs/${driver}`} className={LINK}>
              {t("file.driver")}
            </Link>
          ) : null}
        </Card>
      </div>

      {writes ? (
        <EditForm
          // A new read of a changed file starts the form again.
          key={JSON.stringify(file)}
          file={file}
          onActivity={() => setSaid((s) => ({ ...s, text: "" }))}
          onSaved={() => {
            setSaid((s) => ({ text: t("form.saved"), seq: s.seq + 1 }));
            onRead();
          }}
        />
      ) : null}

      <section aria-labelledby="leaves-title" className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="leaves-title" className="text-h4">
            {t("file.leaves")}
          </h2>
          {writes ? (
            <Button variant="secondary" onClick={() => setAddingLeave(true)}>
              <Icon name="plus" size="sm" />
              {t("leaves.add")}
            </Button>
          ) : null}
        </div>
        <Leaves
          writes={writes}
          staff={{ id: file.id, name: file.full_name }}
          adding={addingLeave}
          onCloseAdd={() => setAddingLeave(false)}
          onChanged={() => {}}
        />
      </section>
    </>
  );
}

/**
 * DR36, RH: PATCH sends only what changed; a refusal is said under its field. Replay is by state: sending again is safe. The changes are
 * those from the file as the server last said it: the one of the page, then the answer of a save. After a lost answer it is read again
 * before anything is compared, and only the fields this person touched are kept (`movedForm`).
 */
function EditForm({
  file,
  onActivity,
  onSaved,
}: {
  file: StaffFile;
  onActivity: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations("backoffice.hr.form");
  const failures = useTranslations("backoffice.hr.file.failures");
  const write = useHrWrite();
  const { reload: reloadSession } = useSession();
  const base = useRef(file);
  // the form of a save whose answer never came
  const lost = useRef<FileForm | null>(null);
  const checking = useRef(false);
  const [reading, setReading] = useState(false);
  const [unread, setUnread] = useState<"reread" | "notFound" | null>(null);
  const busy = write.busy || reading;
  const [form, setForm] = useState<FileForm>(() => formFromFile(file));
  const [unchanged, setUnchanged] = useState(false);
  const fields = useFocusFirstError(write.errors);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (checking.current) return;
    onActivity();
    setUnchanged(false);
    setUnread(null);
    write.clear();
    const incomplete = incompleteInputs(fields.current);
    let sent = form;
    let made = fileChange(base.current, form);
    if ("errors" in made || Object.keys(incomplete).length > 0) {
      write.setErrors({ ...("errors" in made ? made.errors : {}), ...incomplete });
      return;
    }
    if (lost.current) {
      checking.current = true;
      setReading(true);
      const read = await fetchStaffFile(write.client, file.id);
      checking.current = false;
      setReading(false);
      if (read.status === "unauthorized") return reloadSession();
      if (read.status !== "ok")
        return setUnread(read.status === "notFound" ? "notFound" : "reread");
      const before = base.current;
      const moved = movedForm(form, lost.current, base.current, read.item);
      lost.current = null;
      base.current = read.item;
      setForm(moved);
      sent = moved;
      made = fileChange(read.item, moved);
      if ("errors" in made) return write.setErrors(made.errors);
      // The lost save was applied: the server holds what the form says.
      if (made.body === null && JSON.stringify(read.item) !== JSON.stringify(before))
        return onSaved();
    }
    if (made.body === null) return setUnchanged(true);
    const body = made.body;
    const done = await write.run(async (client) => {
      const answer = await updateStaffFile(client, file.id, body);
      if (answer.status === "unsure") lost.current = sent;
      return answer;
    });
    if (done) {
      base.current = done.item;
      setForm(formFromFile(done.item));
      onSaved();
    }
  };
  // A file has its own words for these: there is no window to close here.
  const own =
    unread ?? (write.problem === "unsure" || write.problem === "notFound" ? write.problem : null);

  return (
    <Card as="section" aria-labelledby="edit-title" className="flex flex-col gap-4">
      <h2 id="edit-title" className="text-h4">
        {t("editTitle")}
      </h2>
      <form onSubmit={(event) => void submit(event)} noValidate className="flex flex-col gap-4">
        <fieldset ref={fields} disabled={busy} className="min-w-0">
          <FileFields
            departure
            form={form}
            errors={write.errors}
            onChange={(next) => {
              setForm((f) => ({ ...f, ...next }));
              write.clear();
              setUnchanged(false);
              setUnread(null);
              onActivity();
            }}
          />
        </fieldset>
        {unchanged ? <Alert tone="info">{t("noChange")}</Alert> : null}
        {own ? (
          <Alert tone="error">{failures(own)}</Alert>
        ) : (
          <ProblemAlert problem={write.problem} />
        )}
        <div>
          <Button type="submit" disabled={busy}>
            {busy ? t("sending") : t("save")}
          </Button>
        </div>
      </form>
    </Card>
  );
}
