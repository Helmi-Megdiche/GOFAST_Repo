"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  Button,
  Card,
  Field,
  Input,
  Ltr,
  Select,
  Table,
  TBody,
  Td,
  Textarea,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import type { ListAnswer } from "@/lib/answers";
import {
  LEAVE_KINDS,
  createLeave,
  decideLeave,
  fetchLeaves,
  leaveBody,
  leaveMoves,
  type LeaveDecision,
  type LeaveForm,
  type StaffErrors,
  type StaffLeave,
  type StaffLeaveKind,
  type StaffLeaveStatus,
} from "@/lib/staff";
import { ConfirmDialog } from "../confirm-dialog";
import { Notice } from "../fleet/parts";
import { DateOnly, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { LINK, ViewChips } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { LeaveBadge } from "./labels";
import {
  HrDialog,
  PersonSearch,
  useErrorOf,
  useHrWrite,
  useStaffError,
  type Person,
} from "./shared";

const VIEWS = ["toDecide", "all"] as const;
type View = (typeof VIEWS)[number];
const WAITING: StaffLeaveStatus[] = ["requested"];

/**
 * A26, tab Congés, and the leaves of one file (`staff`). RH records a request, then decides it; Direction reads. `onChanged`: the number
 * of waiting requests in the tab's name is read again.
 */
export function Leaves({
  writes,
  staff,
  adding,
  onCloseAdd,
  onChanged,
}: {
  writes: boolean;
  /** The file's page: its person only, and no filter. */
  staff?: Person;
  adding: boolean;
  onCloseAdd: () => void;
  onChanged: () => void;
}) {
  const t = useTranslations("backoffice.hr");
  const [view, setView] = useState<View>(staff ? "all" : "toDecide");
  const query = {
    ...(staff ? { staff_file_id: staff.id } : {}),
    ...(view === "toDecide" ? { status: WAITING } : {}),
  };
  const { answer, reload } = useRead(
    (client) => fetchLeaves(client, query),
    `hr:leaves ${JSON.stringify(query)}`,
  );
  const [said, setSaid] = useState({ text: "", seq: 0 });
  const changed = (text: string | null) => {
    if (text) setSaid((s) => ({ text, seq: s.seq + 1 }));
    reload();
    onChanged();
  };
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {staff ? null : (
        <ViewChips
          label={t("leaves.viewsLabel")}
          views={VIEWS}
          current={view}
          text={(v) => t(`leaves.views.${v}`)}
          onPick={(v) => {
            setSaid((s) => ({ ...s, text: "" }));
            setView(v);
          }}
        />
      )}
      <Notice text={said.text} seq={said.seq} />
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <Card flush className="flex flex-col">
          <LeaveList
            answer={answer}
            query={query}
            writes={writes}
            person={!staff}
            empty={t(view === "toDecide" ? "leaves.emptyToDecide" : "leaves.empty")}
            onChanged={changed}
          />
        </Card>
      )}
      {adding ? (
        <AddLeave
          staff={staff}
          onClose={(stale) => {
            onCloseAdd();
            if (stale) changed(null);
          }}
          onAdded={() => {
            onCloseAdd();
            changed(t("leaves.added"));
          }}
        />
      ) : null}
    </div>
  );
}

function LeaveList({
  answer,
  query,
  writes,
  person,
  empty,
  onChanged,
}: {
  answer: Extract<ListAnswer<StaffLeave>, { status: "ok" }>;
  query: Parameters<typeof fetchLeaves>[1];
  writes: boolean;
  person: boolean;
  empty: string;
  onChanged: (said: string | null) => void;
}) {
  const t = useTranslations("backoffice.hr.leaves");
  const paged = usePagedList<StaffLeave>(answer, (client, cursor) =>
    fetchLeaves(client, query, cursor),
  );
  const [deciding, setDeciding] = useState<{ leave: StaffLeave; to: LeaveDecision } | null>(null);
  const acts = writes && paged.items.some((leave) => leaveMoves(leave.status).length > 0);
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{empty}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              {person ? <Th>{t("columns.person")}</Th> : null}
              <Th>{t("columns.kind")}</Th>
              <Th>{t("columns.from")}</Th>
              <Th>{t("columns.to")}</Th>
              <Th alignEnd>{t("columns.days")}</Th>
              <Th>{t("columns.state")}</Th>
              {acts ? (
                <Th>
                  <span className="sr-only">{t("columns.actions")}</span>
                </Th>
              ) : null}
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((leave) => (
              <Tr key={leave.id}>
                {person ? (
                  <Td label={t("columns.person")}>
                    <Link href={`/rh/${leave.staff.id}`} className={LINK}>
                      <Name>{leave.staff.name}</Name>
                    </Link>
                  </Td>
                ) : null}
                <Td label={t("columns.kind")}>
                  <span className="inline-flex min-w-0 flex-col group-data-stacked/table:@max-cards:items-end">
                    {t(`kinds.${leave.kind}`)}
                    {leave.note ? (
                      <bdi className="max-w-64 text-2xs break-words text-muted">{leave.note}</bdi>
                    ) : null}
                  </span>
                </Td>
                <Td label={t("columns.from")} className="whitespace-nowrap">
                  <DateOnly value={leave.first_day} style="mediumDate" />
                </Td>
                <Td label={t("columns.to")} className="whitespace-nowrap">
                  <DateOnly value={leave.last_day} style="mediumDate" />
                </Td>
                <Td label={t("columns.days")} alignEnd>
                  <Ltr>{leave.days}</Ltr>
                </Td>
                <Td label={t("columns.state")}>
                  <span className="inline-flex flex-col items-start gap-1 group-data-stacked/table:@max-cards:items-end">
                    <LeaveBadge status={leave.status} />
                    {leave.decided_by?.name ? (
                      <span className="text-2xs text-muted">
                        {t.rich("decidedBy", { name: () => <Name>{leave.decided_by!.name}</Name> })}
                      </span>
                    ) : null}
                  </span>
                </Td>
                {acts ? (
                  <Td alignEnd className="group-data-stacked/table:@max-cards:empty:hidden">
                    {leaveMoves(leave.status).length ? (
                      <span className="flex flex-wrap justify-end gap-2">
                        {leaveMoves(leave.status).map((to) => {
                          const verb = MOVE[to];
                          return (
                            <Button
                              key={to}
                              size="sm"
                              variant={to === "approved" ? "secondary" : "danger"}
                              aria-label={t(`${verb}Of`, { name: leave.staff.name })}
                              onClick={() => setDeciding({ leave, to })}
                            >
                              {t(verb)}
                            </Button>
                          );
                        })}
                      </span>
                    ) : null}
                  </Td>
                ) : null}
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
      <MoreFooter
        count={paged.items.length}
        hasMore={paged.hasMore}
        busy={paged.busy}
        failed={paged.failed}
        onMore={() => void paged.more()}
      />
      {deciding ? (
        <Decide
          {...deciding}
          onClose={(stale) => {
            setDeciding(null);
            if (stale) onChanged(null);
          }}
          onDone={(said) => {
            setDeciding(null);
            onChanged(said);
          }}
        />
      ) : null}
    </>
  );
}

const MOVE = { approved: "approve", refused: "refuse", canceled: "cancel" } as const;

function Decide({
  leave,
  to,
  onClose,
  onDone,
}: {
  leave: StaffLeave;
  to: LeaveDecision;
  onClose: (stale: boolean) => void;
  onDone: (said: string) => void;
}) {
  const t = useTranslations("backoffice.hr.leaves");
  const failures = useTranslations("backoffice.hr.failures");
  const say = useStaffError();
  const write = useHrWrite();
  const error = say(write.errors.status) ?? (write.problem ? failures(write.problem) : null);
  return (
    <ConfirmDialog
      destructive={to !== "approved"}
      open
      title={t(`confirm.${to}.title`)}
      confirm={t(`confirm.${to}.button`)}
      cancel={t("back")}
      sending={t(`confirm.${to}.button`)}
      busy={write.busy}
      error={error}
      onConfirm={() =>
        void write
          .run((client) => decideLeave(client, leave.id, to))
          .then((done) => done && onDone(t(`confirm.${to}.done`)))
      }
      onClose={() => onClose(write.stale.current)}
    >
      <p className="font-semibold text-ink">
        {t.rich("of", {
          name: () => <Name>{leave.staff.name}</Name>,
          from: () => <DateOnly value={leave.first_day} style="mediumDate" />,
          to: () => <DateOnly value={leave.last_day} style="mediumDate" />,
        })}
      </p>
      <p>{t(`confirm.${to}.text`)}</p>
    </ConfirmDialog>
  );
}

function AddLeave({
  staff,
  onClose,
  onAdded,
}: {
  staff?: Person;
  onClose: (stale: boolean) => void;
  onAdded: () => void;
}) {
  const t = useTranslations("backoffice.hr.leaves");
  const form_ = useTranslations("backoffice.hr.form");
  const write = useHrWrite();
  const errorOf = useErrorOf(write.errors);
  const [person, setPerson] = useState<Person | null>(staff ?? null);
  const [form, setForm] = useState<Omit<LeaveForm, "person">>({
    kind: "",
    firstDay: "",
    lastDay: "",
    note: "",
  });
  const change = (next: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...next }));
    write.clear();
  };
  const submit = async (incomplete: StaffErrors) => {
    const made = leaveBody({ ...form, person: person?.id ?? null });
    if ("errors" in made || Object.keys(incomplete).length > 0) {
      write.setErrors({ ...("errors" in made ? made.errors : {}), ...incomplete });
      return;
    }
    if (await write.run((client) => createLeave(client, made.body))) onAdded();
  };
  return (
    <HrDialog
      title={t("form.title")}
      submit={form_("submit")}
      busy={write.busy}
      errors={write.errors}
      problem={write.problem}
      onSubmit={(incomplete) => void submit(incomplete)}
      onClose={() => onClose(write.stale.current)}
    >
      <div className="grid min-w-0 items-start gap-4 sm:grid-cols-2">
        {staff ? null : (
          <PersonSearch
            person={person}
            error={errorOf("staff_file_id")}
            onChange={(next) => {
              setPerson(next);
              write.clear();
            }}
          />
        )}
        <Field label={t("form.kind")} error={errorOf("kind")} required>
          <Select
            name="kind"
            value={form.kind}
            onChange={(e) => change({ kind: e.target.value as StaffLeaveKind | "" })}
          >
            <option value="">{form_("statusChoose")}</option>
            {LEAVE_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {t(`kinds.${kind}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("form.firstDay")} error={errorOf("first_day")} required>
          <Input
            type="date"
            name="first_day"
            dir="ltr"
            max="9999-12-31"
            value={form.firstDay}
            onChange={(e) => change({ firstDay: e.target.value })}
          />
        </Field>
        <Field label={t("form.lastDay")} error={errorOf("last_day")} required>
          <Input
            type="date"
            name="last_day"
            dir="ltr"
            max="9999-12-31"
            value={form.lastDay}
            onChange={(e) => change({ lastDay: e.target.value })}
          />
        </Field>
      </div>
      <Field label={t("form.note")} error={errorOf("note")}>
        <Textarea
          name="note"
          dir="auto"
          maxLength={500}
          value={form.note}
          onChange={(e) => change({ note: e.target.value })}
        />
      </Field>
    </HrDialog>
  );
}
