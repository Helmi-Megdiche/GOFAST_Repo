"use client";

import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import {
  BANK_LIMITS,
  parseDelimited,
  readBankLines,
  type BankColumns,
  type BankReadLine,
} from "@fastgo/domain";
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Field,
  FileAttach,
  Input,
  Ltr,
  PageHeader,
  Select,
} from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  accountKey,
  accountNames,
  decodeStatement,
  fetchStatements,
  guessStatement,
  importStatement,
  presetColumns,
  previewWarnings,
  removeStatement,
  type BankStatementImported,
} from "@/lib/bank-statements";
import { todayTunis } from "@/lib/dates";
import { ConfirmDialog } from "../confirm-dialog";
import { ltrNumber } from "../format";
import { ForbiddenPage } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { ColumnChoices, FirstRows, KnownLines, Preview, PreviewWarnings } from "./import-parts";
import { useBankStep } from "./shared";

const NEW = "\u0000new";
type Loaded = { file: File; text: string };
type FileProblem = "fileTooBig" | "fileNotText" | "fileEmpty" | "fileUnreadable" | "fileName";

/** The file as text, or why it is not sent at all. */
async function load(file: File): Promise<Loaded | FileProblem> {
  if (file.name.length > BANK_LIMITS.fileName) return "fileName";
  // At most 3 bytes per character in the encodings read here.
  if (file.size > BANK_LIMITS.characters * 3) return "fileTooBig";
  let text: string;
  try {
    text = decodeStatement(new Uint8Array(await file.arrayBuffer()));
  } catch {
    return "fileUnreadable";
  }
  if (text.includes("\u0000")) return "fileNotText";
  if (text.trim() === "") return "fileEmpty";
  if (text.length > BANK_LIMITS.characters) return "fileTooBig";
  return { file, text };
}

function Step({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card as="section" aria-label={title} className="flex min-w-0 flex-col gap-4">
      <h2 className="text-h4">{title}</h2>
      {children}
    </Card>
  );
}

/** FIN-11 (YB2): file and account, columns, preview, on one page. The file and the choices stay after a refusal or a lost answer. */
export function ImportScreen() {
  const t = useTranslations("backoffice.bankStatements");
  const p = useTranslations("backoffice.bankStatements.importPage");
  const statements = useRead((client) => fetchStatements(client), "bank-statements:import");
  const step = useBankStep<BankStatementImported>();
  const [picked, setPicked] = useState<File | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [fileProblem, setFileProblem] = useState<FileProblem | null>(null);
  const [choice, setChoice] = useState("");
  const [newName, setNewName] = useState("");
  const [noAccount, setNoAccount] = useState(false);
  const [edited, setEdited] = useState<BankColumns | null>(null);
  // The offer the edits by hand started from: another account offers other columns, never those the edits hold. Another separator
  // makes a new one.
  const [base, setBase] = useState<ReturnType<typeof guessStatement> | null>(null);
  // With the lines the import took as already known, as the preview read them.
  const [result, setResult] = useState<{
    statement: BankStatementImported;
    known: BankReadLine[];
  } | null>(null);
  const [removed, setRemoved] = useState(false);
  // The file, the columns and the day of what the person compared with the statement.
  const [comparedFor, setComparedFor] = useState<{ loaded: Loaded; readKey: string } | null>(null);
  const [notCompared, setNotCompared] = useState(false);
  const [, readAgain] = useReducer((n: number) => n + 1, 0);
  const reading = useRef(0);
  const accountBox = useRef<HTMLDivElement>(null);

  const items = statements.answer?.status === "ok" ? statements.answer.items : null;
  const accounts = accountNames(items ?? []);
  const typed = accounts.length === 0 || choice === NEW;
  const account = (typed ? newName : choice).replace(/\s+/g, " ").trim();
  const last = account
    ? items?.find((s) => accountKey(s.account) === accountKey(account))?.columns
    : undefined;

  const text = loaded?.text;
  const guess = useMemo(() => (text ? guessStatement(text) : null), [text]);
  const preset = useMemo(() => (text ? presetColumns(text, last) : null), [text, last]);
  const columns = edited ?? preset?.columns ?? guess?.columns ?? null;
  const rows = useMemo(
    () => (text && columns ? parseDelimited(text, columns.delimiter) : []),
    [text, columns?.delimiter], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const today = todayTunis();
  const read = useMemo(
    () => (text && columns ? readBankLines(text, columns, today) : null),
    [text, columns, today],
  );
  const warnings = useMemo(
    () => (text && columns ? previewWarnings(text, columns, today) : null),
    [text, columns, today],
  );
  // Until the person points at another amount column.
  const offered = base ?? preset ?? guess;
  const uncertain =
    !!offered?.uncertain &&
    JSON.stringify(columns?.amount) === JSON.stringify(offered.columns.amount);
  const changed =
    !!preset?.changed &&
    columns?.decimal === preset.columns.decimal &&
    columns.date_format === preset.columns.date_format;
  // The guess of the columns can be wrong: nothing leaves before the person compared what was read with the statement. Another file,
  // another choice of columns or another day (a line of tomorrow is read after midnight) asks again.
  const readKey = JSON.stringify([columns, today]);
  const compared =
    loaded !== null && comparedFor?.loaded === loaded && comparedFor.readKey === readKey;
  const tooMany = read !== null && read.lines.length + read.skipped.length > BANK_LIMITS.rows;

  async function pick(file: File | null) {
    const mine = ++reading.current;
    setPicked(file);
    setLoaded(null);
    setEdited(null);
    setBase(null);
    setFileProblem(null);
    setRemoved(false);
    setNotCompared(false);
    step.setError(null);
    if (!file) return;
    const answer = await load(file);
    if (reading.current !== mine) return;
    if (typeof answer === "string") {
      setPicked(null);
      setFileProblem(answer);
    } else setLoaded(answer);
  }

  async function submit() {
    if (!loaded || !columns) return;
    setRemoved(false);
    if (!account) {
      setNoAccount(true);
      accountBox.current?.querySelector<HTMLElement>("input, select")?.focus();
      return;
    }
    // The page does not draw itself again at midnight, and the two states below may already be so: draw it, for the new day.
    if (!compared || todayTunis() !== today) {
      readAgain();
      setComparedFor(null);
      setNotCompared(true);
      document.getElementById("bank-compared")?.focus();
      return;
    }
    const body = { account, file_name: loaded.file.name, content: loaded.text, columns };
    const done = await step.run(JSON.stringify(body), (client, key) =>
      importStatement(client, body, key),
    );
    if (done && read)
      setResult({
        statement: done,
        known: read.lines.filter((line) => done.known_rows.includes(line.row)),
      });
  }

  if (statements.answer?.status === "forbidden") return <ForbiddenPage />;

  const header = (
    <PageHeader
      title={p("title")}
      subtitle={p("intro")}
      actions={
        <Button as={Link} href="/reglements/releves" variant="ghost">
          {p("back")}
        </Button>
      }
    />
  );
  if (result)
    return (
      <>
        {header}
        <Result
          result={result.statement}
          known={result.known}
          onRemoved={() => {
            // The file and the columns are still here: fix them and import again.
            setResult(null);
            setRemoved(true);
            statements.reload();
          }}
          onAgain={() => {
            setResult(null);
            void pick(null);
            statements.reload();
          }}
        />
      </>
    );

  const accountError = noAccount && !account ? p("accountMissing") : undefined;
  const nameField = (
    <Field
      label={accounts.length === 0 ? p("account") : p("accountName")}
      hint={p("accountHint")}
      required
      error={accountError}
    >
      <Input
        autoComplete="off"
        maxLength={BANK_LIMITS.account}
        value={newName}
        onChange={(e) => setNewName(e.target.value)}
      />
    </Field>
  );

  return (
    <>
      {header}
      {removed ? <Alert tone="success">{t("done.removed")}</Alert> : null}
      <Step title={p("step1")}>
        <div className="grid items-start gap-4 md:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1.5">
            <FileAttach
              label={p("file")}
              removeLabel={p("fileRemove")}
              accept=".csv,.txt,text/csv,text/plain"
              value={picked}
              error={fileProblem ? p(fileProblem) : null}
              onChange={(file) => void pick(file)}
            />
          </div>
          <div ref={accountBox} className="flex min-w-0 flex-col gap-3">
            {accounts.length > 0 ? (
              <Field
                label={p("account")}
                required
                error={choice === NEW ? undefined : accountError}
              >
                <Select value={choice} onChange={(e) => setChoice(e.target.value)}>
                  <option value="">{p("accountChoose")}</option>
                  {accounts.map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                  <option value={NEW}>{p("accountNew")}</option>
                </Select>
              </Field>
            ) : null}
            {typed ? nameField : null}
          </div>
        </div>
      </Step>

      <Step title={p("step2")}>
        {text && columns ? (
          <>
            <p className="text-sm text-muted">
              {!edited && preset ? p("preset") : edited ? null : p("guess")}
            </p>
            <FirstRows rows={rows} columns={columns} />
            <ColumnChoices
              rows={rows}
              columns={columns}
              onChange={(next) => {
                step.setError(null);
                // Another separator cuts other columns: they are guessed again.
                if (next.delimiter === columns.delimiter) {
                  setBase(offered);
                  return setEdited(next);
                }
                const again = guessStatement(text, next.delimiter);
                setBase(again);
                setEdited(again.columns);
              }}
            />
          </>
        ) : (
          <p className="text-muted">{p("waiting")}</p>
        )}
      </Step>

      <Step title={p("step3")}>
        {warnings ? (
          <PreviewWarnings
            {...warnings}
            uncertain={uncertain || warnings.amountElsewhere}
            changed={changed}
          />
        ) : null}
        {read ? <Preview read={read} /> : <p className="text-muted">{p("waiting")}</p>}
        {read && read.lines.length > 0 ? (
          <Checkbox
            id="bank-compared"
            label={p("compared")}
            error={notCompared && !compared ? p("comparedMissing") : undefined}
            checked={compared}
            onChange={(e) => {
              // After midnight the file is read again first: the box stays empty, and says why.
              setNotCompared(todayTunis() !== today);
              setComparedFor(e.target.checked && loaded ? { loaded, readKey } : null);
            }}
          />
        ) : null}
        {tooMany ? <Alert tone="error">{t("errors.tooManyLines")}</Alert> : null}
        {step.error ? <Alert tone="error">{step.error}</Alert> : null}
        {read ? (
          <Button
            className="self-start max-sm:self-stretch"
            disabled={step.busy || tooMany || read.lines.length === 0}
            aria-busy={step.busy}
            onClick={() => void submit()}
          >
            {/* One span: the button's gap must not spread the words of the sentence apart. */}
            <span>
              {step.busy
                ? p("sending")
                : p.rich("submit", { count: read.lines.length, n: ltrNumber })}
            </span>
          </Button>
        ) : null}
      </Step>
    </>
  );
}

function Result({
  result,
  known,
  onRemoved,
  onAgain,
}: {
  result: BankStatementImported;
  known: BankReadLine[];
  onRemoved: () => void;
  onAgain: () => void;
}) {
  const t = useTranslations("backoffice.bankStatements");
  const r = useTranslations("backoffice.bankStatements.result");
  const [asking, setAsking] = useState(false);
  const step = useBankStep<true>();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const figures = [
    ["added", result.line_count],
    ["known", result.known_count],
    ["matched", result.matched_count],
    ["skipped", result.skipped.length],
  ] as const;
  return (
    <Card as="section" aria-labelledby="bank-result-title" className="flex flex-col gap-4">
      <h2 ref={heading} id="bank-result-title" tabIndex={-1} className="text-h4">
        {r("title")}
      </h2>
      <p className="text-sm text-muted">
        <bdi dir="ltr">{result.file_name}</bdi> · <bdi>{result.account}</bdi>
      </p>
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {figures.map(([name, value]) => (
          <div key={name} data-figure={name} className="rounded-lg bg-fill-subtle px-4 py-3">
            <dt className="text-2xs font-semibold text-muted">{r(name)}</dt>
            <dd className="text-h4">
              <Ltr>{value}</Ltr>
            </dd>
          </div>
        ))}
      </dl>
      {known.length > 0 ? <KnownLines lines={known} /> : null}
      {result.look_alike_count > 0 ? (
        <Alert tone="warning">
          <span className="flex flex-col items-start gap-2">
            <span>{r.rich("lookAlike", { count: result.look_alike_count, n: ltrNumber })}</span>
            <Button size="sm" variant="danger" onClick={() => setAsking(true)}>
              {r("remove")}
            </Button>
          </span>
        </Alert>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button
          as={Link}
          href={`/reglements/releves?${new URLSearchParams({ compte: result.account })}`}
        >
          {r("view")}
        </Button>
        <Button variant="ghost" onClick={onAgain}>
          {r("again")}
        </Button>
      </div>
      <ConfirmDialog
        destructive
        open={asking}
        title={t("files.removeTitle")}
        confirm={t("files.removeSubmit")}
        cancel={t("files.keep")}
        sending={t("files.sending")}
        busy={step.busy}
        error={step.error}
        onConfirm={() =>
          void step
            .run(result.id, (client) => removeStatement(client, result.id))
            .then((done) => {
              if (done) onRemoved();
            })
        }
        onClose={() => {
          setAsking(false);
          step.setError(null);
        }}
      >
        <p>
          {t.rich("files.removeText", {
            file: () => <bdi dir="ltr">{result.file_name}</bdi>,
          })}
        </p>
      </ConfirmDialog>
    </Card>
  );
}
