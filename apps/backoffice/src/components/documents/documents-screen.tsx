"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { addableKinds, type DocumentKind } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import {
  Alert,
  Badge,
  Button,
  Card,
  Icon,
  Input,
  Ltr,
  PageHeader,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { Link, usePathname, useRouter } from "@/i18n/navigation";
import type { ListAnswer } from "@/lib/answers";
import { createFileClient } from "@/lib/claim-files";
import { todayTunis } from "@/lib/dates";
import { createDebounce } from "@/lib/debounce";
import {
  DOCUMENT_SEARCH_MAX,
  chipsFor,
  documentFiltersToSearch,
  documentQuery,
  fetchDocuments,
  iconOfDocument,
  linkPath,
  openLibraryDocument,
  parseDocumentFilters,
  removeDocument,
  retentionOf,
  type Document,
  type DocumentChip,
  type DocumentQuery,
  type RemoveRefusal,
} from "@/lib/documents";
import { isShellRole, type ShellRole } from "@/lib/nav";
import { ConfirmDialog } from "../confirm-dialog";
import { FileTile } from "../file-tile";
import { DateOnly, DateTime, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { LINK, ViewChips } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { AddDocumentDialog } from "./add-dialog";

const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_MAX_WAIT_MS = 2000;

/** A28 (GES-02, DR31). The address holds the chip (`vue`) and the search (`q`). */
export function DocumentsScreen() {
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  return isShellRole(role) ? <Documents role={role} /> : <ForbiddenPage />;
}

function Documents({ role }: { role: ShellRole }) {
  const t = useTranslations("backoffice.documents");
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const filters = parseDocumentFilters(new URLSearchParams(params.toString()), role);
  const query = documentQuery(filters, role, (kind: DocumentKind) => t(`kinds.${kind}`));
  const { answer, reload } = useRead(
    (client) => fetchDocuments(client, query),
    `documents ${JSON.stringify(query)}`,
  );
  const [adding, setAdding] = useState(false);
  const [done, setDone] = useState<"added" | "removed" | null>(null);

  // The add dialog gives the focus back to its button, also where the click that opened it did not focus it (Safari).
  // `Button` takes no ref: it is reached through a box that draws nothing.
  const addBox = useRef<HTMLSpanElement>(null);
  const wasAdding = useRef(false);
  useEffect(() => {
    if (wasAdding.current && !adding) addBox.current?.querySelector("button")?.focus();
    wasAdding.current = adding;
  }, [adding]);
  // A list read again after "Retirer" takes the button that had the focus with it: the focus goes to the heading of the list.
  const listHeading = useRef<HTMLHeadingElement>(null);
  const [reread, setReread] = useState(0);
  useEffect(() => {
    if (reread) listHeading.current?.focus();
  }, [reread]);
  const rereadAfterRemoval = () => {
    setReread((n) => n + 1);
    reload();
  };

  // The field follows the address when it changes from elsewhere (back, a link), not when the field itself wrote it.
  const [text, setText] = useState(filters.q);
  const [seen, setSeen] = useState(filters.q);
  const [written, setWritten] = useState(filters.q);
  if (filters.q !== seen) {
    setSeen(filters.q);
    if (filters.q !== written) {
      setText(filters.q);
      setWritten(filters.q);
    }
  }
  const go = (
    view: DocumentChip,
    typed: string,
    how: "push" | "replace",
    /** null: the whole library again. */
    only: { vehicle?: string; staff?: string } | null = {
      vehicle: filters.vehicle,
      staff: filters.staff,
    },
  ) => {
    const q = typed.trim();
    setWritten(q);
    const search = documentFiltersToSearch({ view, q, ...only });
    router[how](search ? `${pathname}?${search}` : pathname, { scroll: false });
  };
  const latest = useRef({ view: filters.view, text, go });
  useEffect(() => {
    latest.current = { view: filters.view, text, go };
  });
  const debounce = useRef<ReturnType<typeof createDebounce> | null>(null);
  useEffect(() => {
    const d = createDebounce(
      () => latest.current.go(latest.current.view, latest.current.text, "replace"),
      SEARCH_DEBOUNCE_MS,
      SEARCH_MAX_WAIT_MS,
    );
    debounce.current = d;
    return () => d.cancel();
  }, []);

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const kinds = addableKinds(role);
  return (
    <>
      <PageHeader
        title={t("title")}
        actions={
          kinds.length ? (
            <span ref={addBox} className="contents">
              <Button
                onClick={() => {
                  setDone(null);
                  setAdding(true);
                }}
              >
                <Icon name="ul" size="sm" />
                {t("add")}
              </Button>
            </span>
          ) : null
        }
      />
      {done ? (
        <Alert tone="success">{t(done === "added" ? "form.added" : "removal.done")}</Alert>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-md">
          <Icon
            name="search"
            size="sm"
            className="pointer-events-none absolute inset-y-0 start-3 my-auto text-muted"
          />
          <Input
            type="search"
            aria-label={t("search")}
            placeholder={t("search")}
            value={text}
            maxLength={DOCUMENT_SEARCH_MAX}
            autoComplete="off"
            className="ps-10"
            onChange={(e) => {
              setText(e.target.value);
              debounce.current?.call();
            }}
          />
        </div>
        <ViewChips
          label={t("viewsLabel")}
          views={chipsFor(role)}
          current={filters.view}
          text={(view) => t(`views.${view}`)}
          onPick={(view) => {
            debounce.current?.cancel();
            go(view, text, "push");
          }}
        />
      </div>
      {filters.vehicle ? (
        <Alert tone="info">
          <span className="flex flex-wrap gap-x-4 gap-y-1">
            <span>{t("vehicleFilter.label")}</span>
            <Link href={`/flotte/${filters.vehicle}`} className="font-semibold underline">
              {t("vehicleFilter.open")}
            </Link>
            <Link href={pathname} className="font-semibold underline">
              {t("vehicleFilter.clear")}
            </Link>
          </span>
        </Alert>
      ) : null}
      {filters.staff ? (
        <Alert tone="info">
          <span className="flex flex-wrap gap-x-4 gap-y-1">
            <span>{t("staffFilter.label")}</span>
            <Link href={`/rh/${filters.staff}`} className="font-semibold underline">
              {t("staffFilter.open")}
            </Link>
            <Link href={pathname} className="font-semibold underline">
              {t("staffFilter.clear")}
            </Link>
          </span>
        </Alert>
      ) : null}
      {/* Never in the flow: a heading that goes away when it loses the focus would move the row under the next press. The list shows the focus. */}
      <h2 ref={listHeading} tabIndex={-1} className="peer sr-only">
        {t("listHeading")}
      </h2>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <Card
          flush
          className="flex flex-col peer-focus:outline-2 peer-focus:outline-offset-2 peer-focus:outline-orange-dark"
        >
          <DocumentTable
            answer={answer}
            query={query}
            role={role}
            onRemoving={() => setDone(null)}
            onRemoved={() => {
              setDone("removed");
              rereadAfterRemoval();
            }}
            onStale={rereadAfterRemoval}
          />
        </Card>
      )}
      {kinds.length ? (
        // A new dialog after a removal: the keys it kept would have the server repeat the answer of a document that is gone.
        <AddDocumentDialog
          key={reread}
          open={adding}
          kinds={kinds}
          onClose={(stale) => {
            setAdding(false);
            if (stale) reload();
          }}
          onAdded={() => {
            setAdding(false);
            setDone("added");
            // The newest document is first on the unfiltered list.
            debounce.current?.cancel();
            setText("");
            go("all", "", "replace", null);
            reload();
          }}
        />
      ) : null}
    </>
  );
}

function DocumentTable({
  answer,
  query,
  role,
  onRemoving,
  onRemoved,
  onStale,
}: {
  answer: Extract<ListAnswer<Document>, { status: "ok" }>;
  query: DocumentQuery;
  role: ShellRole;
  onRemoving: () => void;
  onRemoved: () => void;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.documents");
  const paged = usePagedList<Document>(answer, (client, cursor) =>
    fetchDocuments(client, query, cursor),
  );
  const [fileClient] = useState(() => createFileClient());
  const [removing, setRemoving] = useState<Document | null>(null);
  const today = todayTunis();
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("columns.document")}</Th>
              <Th>{t("columns.type")}</Th>
              <Th>{t("columns.linked")}</Th>
              <Th>{t("columns.added")}</Th>
              <Th>{t("columns.retention")}</Th>
              <Th>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((doc) => (
              <DocumentRow
                key={`${doc.source}:${doc.id}`}
                doc={doc}
                role={role}
                today={today}
                client={fileClient}
                onRemove={() => {
                  onRemoving();
                  setRemoving(doc);
                }}
              />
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
      <RemoveDialog
        doc={removing}
        onClose={(stale) => {
          setRemoving(null);
          if (stale) onStale();
        }}
        onRemoved={() => {
          setRemoving(null);
          onRemoved();
        }}
      />
    </>
  );
}

function DocumentRow({
  doc,
  role,
  today,
  client,
  onRemove,
}: {
  doc: Document;
  role: ShellRole;
  today: string;
  client: ReturnType<typeof createFileClient>;
  onRemove: () => void;
}) {
  const t = useTranslations("backoffice.documents");
  const locale = useLocale() as Locale;
  const path = linkPath(role, doc.link);
  const label = doc.link.label;
  const linked = !label ? (
    <span className="text-muted">{t("noName")}</span>
  ) : doc.link.type === "order" ? (
    <Ltr>{label}</Ltr>
  ) : doc.link.type === "expense" ? (
    <ExpenseLabel label={label} />
  ) : (
    <Name>{label}</Name>
  );
  return (
    <Tr data-document={doc.id}>
      <Td label={t("columns.document")}>
        <span className="inline-flex min-w-0 items-center gap-2">
          <Icon name={iconOfDocument(doc.kind)} size="sm" className="shrink-0 text-muted" />
          <bdi dir="ltr" className="min-w-0 break-all">
            {doc.name}
          </bdi>
        </span>
      </Td>
      <Td label={t("columns.type")}>{t(`kinds.${doc.kind}`)}</Td>
      <Td label={t("columns.linked")}>
        {path && label ? (
          <Link href={path} className={`break-words ${LINK}`}>
            {linked}
          </Link>
        ) : (
          linked
        )}
      </Td>
      <Td label={t("columns.added")} className="whitespace-nowrap">
        <DateTime value={doc.added_at} style="mediumDate" />
      </Td>
      <Td label={t("columns.retention")}>
        <Conservation doc={doc} today={today} />
      </Td>
      <Td alignEnd>
        <span className="flex flex-wrap items-start justify-end gap-2">
          <FileTile
            button={{ text: t("open"), name: t("openOf", { name: doc.name }) }}
            label={doc.name}
            fileName={doc.name}
            contentType={doc.content_type}
            load={() => openLibraryDocument(client, doc, locale)}
            failureText={(failure) => t(`failure.${failure}`)}
          />
          {doc.can_remove ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t("removeOf", { name: doc.name })}
              onClick={onRemove}
            >
              {t("remove")}
            </Button>
          ) : null}
        </span>
      </Td>
    </Tr>
  );
}

/** "2026-12-20 · 123 TU 4567 · Station Agil": the day is shown in the reader's language. */
function ExpenseLabel({ label }: { label: string }) {
  const [, day, rest] = /^(\d{4}-\d{2}-\d{2})(.*)$/.exec(label) ?? [];
  return day ? (
    <span>
      <DateOnly value={day} style="mediumDate" />
      <bdi>{rest}</bdi>
    </span>
  ) : (
    <Name>{label}</Name>
  );
}

function Conservation({ doc, today }: { doc: Document; today: string }) {
  const t = useTranslations("backoffice.documents.retention");
  const kept = retentionOf(doc, today);
  const n = (chunks: React.ReactNode) => <Ltr>{chunks}</Ltr>;
  switch (kept.kind) {
    case "expired":
      return (
        <Badge tone="danger" className="whitespace-normal">
          <span>
            {t.rich("expired", { date: () => <DateOnly value={kept.date} style="mediumDate" /> })}
          </span>
        </Badge>
      );
    case "today":
      return <Badge tone="warning">{t("today")}</Badge>;
    case "expiresIn": {
      const text = <span>{t.rich("expiresIn", { count: kept.days, n })}</span>;
      return kept.soon ? (
        <Badge tone="warning" className="whitespace-normal">
          {text}
        </Badge>
      ) : (
        text
      );
    }
    case "years":
    case "months":
      return <span>{t.rich(kept.kind, { count: kept.count, n })}</span>;
    default:
      return <span className="text-muted">{t(kept.kind)}</span>;
  }
}

/** "Retirer": the document leaves the list; the file stays until its period. A second 204 is the same answer. */
function RemoveDialog({
  doc,
  onClose,
  onRemoved,
}: {
  doc: Document | null;
  /** `stale`: the list no longer says what the server holds. */
  onClose: (stale: boolean) => void;
  onRemoved: () => void;
}) {
  const t = useTranslations("backoffice.documents.removal");
  const { client, reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<RemoveRefusal | "lost" | null>(null);
  async function confirm(id: string) {
    setBusy(true);
    setProblem(null);
    const answer = await removeDocument(client, id);
    setBusy(false);
    if (answer.status === "ok") return onRemoved();
    if (answer.status === "unauthorized") return reload();
    setProblem(answer.status === "refused" ? answer.refusal : "lost");
  }
  return (
    <ConfirmDialog
      open={doc !== null}
      title={t("title")}
      confirm={t("confirm")}
      cancel={t("cancel")}
      sending={t("sending")}
      busy={busy}
      error={problem ? t(problem) : null}
      onConfirm={() => doc && void confirm(doc.id)}
      onClose={() => {
        const stale = problem !== null;
        setProblem(null);
        onClose(stale);
      }}
    >
      {doc ? (
        <p className="font-semibold text-ink">
          <bdi dir="ltr" className="break-all">
            {doc.name}
          </bdi>
        </p>
      ) : null}
      <p>{t("text")}</p>
    </ConfirmDialog>
  );
}
