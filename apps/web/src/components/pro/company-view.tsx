"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, Field, Icon, Input, KeyValue, Ltr } from "@fastgo/ui";
import { BILLING_ADDRESS_MAX_LENGTH, TAX_NUMBER_MAX_LENGTH, isTaxNumber } from "@fastgo/domain";
import { useLoader, type Loaded } from "@/components/account/use-loader";
import { DateTime, Money } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { merchantPort, sharedAuthPort } from "@/lib/data";
import type { CompanyChanges, CompanyContract, CompanyProfile } from "@/lib/data/company";
import type { Session } from "@/lib/data/session";
import { AdminOnly } from "./admin-only";
import { attempt } from "./attempt";
import { LoadError, Loading } from "./load-state";

/**
 * PRO-01: the company account. Four reads, each in its own card: one failing leaves the others.
 * The admin edits the tax number and the billing address; staff change the rest (DR13). For the
 * company's admins (H5).
 */
export function CompanyView() {
  const t = useTranslations("merchantCompany");
  return (
    <AdminOnly message={t("adminOnly")}>{(session) => <Company session={session} />}</AdminOnly>
  );
}

function Company({ session }: { session: Session }) {
  const t = useTranslations("merchantCompany");
  const company = useLoader((session) => merchantPort().getCompany(session), "company-profile");
  const contract = useLoader((session) => merchantPort().getContract(session), "company-contract");
  const team = useLoader((session) => merchantPort().listMembers(session), "company-team");
  const points = useLoader((session) => merchantPort().listPoints(session), "company-points");

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Section name="legal" title={t("legal.title")} read={company}>
        {(data) => (
          <Legal
            session={session}
            company={data}
            reload={company.reload}
            refresh={company.refresh}
          />
        )}
      </Section>
      <Section name="contract" title={t("contract.title")} read={contract}>
        {(data) => <Contract contract={data} />}
      </Section>
      <Section name="team" title={t("team.title")} read={team}>
        {(members) => (
          <Count
            text={t("team.count", { count: members.length })}
            href="/pro/equipe"
            link={t("team.link")}
          />
        )}
      </Section>
      <Section name="points" title={t("points.title")} read={points}>
        {(list) => (
          <Count
            text={t("points.count", { count: list.length })}
            href="/pro/points"
            link={t("points.link")}
          />
        )}
      </Section>
    </div>
  );
}

function Section<T>({
  name,
  title,
  read,
  children,
}: {
  name: "legal" | "contract" | "team" | "points";
  title: string;
  read: { state: Loaded<T>; reload: () => void };
  children: (data: T) => ReactNode;
}) {
  const t = useTranslations("merchantCompany");
  const { state, reload } = read;
  return (
    <Card as="section" aria-labelledby={`company-${name}`} data-company={name}>
      <div className="flex h-full min-w-0 flex-col gap-3">
        <h2 id={`company-${name}`} className="text-h4">
          {title}
        </h2>
        {state.status === "loading" ? <Loading>{t("loading")}</Loading> : null}
        {state.status === "error" ? (
          <LoadError title={t(`${name}.error`)} retry={t("retry")} onRetry={reload} />
        ) : null}
        {state.status === "ready" ? children(state.data) : null}
      </div>
    </Card>
  );
}

const LINK =
  "inline-flex min-h-11 items-center gap-1 self-start font-semibold text-ink underline underline-offset-4";

function More({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className={LINK}>
      {children}
      <Icon name="cr" size="sm" />
    </Link>
  );
}

function Legal({
  session,
  company,
  reload,
  refresh,
}: {
  session: Session;
  company: CompanyProfile;
  reload: () => void;
  refresh: () => Promise<boolean>;
}) {
  const t = useTranslations("merchantCompany.legal");
  const tErrors = useTranslations("apiErrors");
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const closed = useRef(false);

  // The button is gone while the form is open: the focus goes back to it once the form closes.
  useEffect(() => {
    if (editing || !closed.current) return;
    closed.current = false;
    document.getElementById("company-edit")?.focus();
  }, [editing]);

  function close() {
    closed.current = true;
    setEditing(false);
  }

  /** 403: the role changed elsewhere. Ask who we are again, so the page follows (RV-33). */
  function refused() {
    close();
    setProblem(tErrors("ACCESS_DENIED"));
    void sharedAuthPort().refreshSession().then(reload);
  }

  const missing = (text: string) => <span className="text-muted">{text}</span>;

  return (
    <>
      {/* The two values the form edits are not shown twice while it is open. */}
      <KeyValue
        items={[
          { term: t("name"), value: <span className="break-words">{company.legalName}</span> },
          ...(editing
            ? []
            : [
                {
                  term: t("taxNumber"),
                  value: company.taxNumber ? (
                    <Ltr mono className="break-all">
                      {company.taxNumber}
                    </Ltr>
                  ) : (
                    missing(t("notGiven"))
                  ),
                },
                {
                  term: t("billingAddress"),
                  value: company.billingAddress ? (
                    <bdi className="break-words">{company.billingAddress}</bdi>
                  ) : (
                    missing(t("notGiven"))
                  ),
                },
              ]),
          { term: t("since"), value: <DateTime value={company.createdAt} style="date" /> },
        ]}
      />
      {!company.taxNumber && !company.billingAddress ? (
        <p className="text-sm text-muted">{t("noneOnInvoices")}</p>
      ) : null}
      <p role="status" className="text-sm font-medium text-success empty:hidden">
        {notice}
      </p>
      {problem ? <Alert tone="error">{problem}</Alert> : null}
      {editing ? (
        <CompanyForm
          session={session}
          company={company}
          onCancel={close}
          onSaved={() => {
            close();
            setNotice(t("saved"));
            reload();
          }}
          onForbidden={refused}
          onFailed={() => void refresh()}
        />
      ) : (
        <Button
          id="company-edit"
          variant="ghost"
          className="self-start"
          onClick={() => {
            setNotice(null);
            setProblem(null);
            setEditing(true);
          }}
        >
          <Icon name="edit" size="sm" />
          {t("edit")}
        </Button>
      )}
      <p className="mt-auto pt-2 text-sm text-muted">
        {t.rich("correct", {
          link: (chunks) => (
            <Link href="/contact" className="font-semibold text-ink underline underline-offset-4">
              {chunks}
            </Link>
          ),
        })}
      </p>
    </>
  );
}

/**
 * The two fields the admin changes (FIN-01). Only what differs from the values the form opened with
 * is sent; nothing changed closes it without a call.
 */
function CompanyForm({
  session,
  company,
  onCancel,
  onSaved,
  onForbidden,
  onFailed,
}: {
  session: Session;
  company: CompanyProfile;
  onCancel: () => void;
  onSaved: () => void;
  onForbidden: () => void;
  onFailed: () => void;
}) {
  const t = useTranslations("merchantCompany.legal");
  const message = useErrorMessage();
  const locale = useLocale();
  const [opened] = useState(company);
  const [taxNumber, setTaxNumber] = useState(company.taxNumber ?? "");
  const [billingAddress, setBillingAddress] = useState(company.billingAddress ?? "");
  const [errors, setErrors] = useState<{ tax?: string; address?: string }>({});
  const [problem, setProblem] = useState<"failed" | "closed" | null>(null);
  const [busy, setBusy] = useState(false);
  const taxRef = useRef<HTMLInputElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);

  function showErrors(next: { tax?: string; address?: string }) {
    setErrors(next);
    if (next.tax) taxRef.current?.focus();
    else if (next.address) addressRef.current?.focus();
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const tax = taxNumber.trim() || null;
    const address = billingAddress.trim() || null;
    setProblem(null);
    if (tax && !isTaxNumber(tax)) return showErrors({ tax: "taxNumberInvalid" });
    setErrors({});
    const changes: CompanyChanges = {
      ...(tax === opened.taxNumber ? {} : { taxNumber: tax }),
      ...(address === opened.billingAddress ? {} : { billingAddress: address }),
    };
    if (Object.keys(changes).length === 0) return onCancel();
    setBusy(true);
    const result = await attempt(locale, () => merchantPort().updateCompany(session, changes));
    // The form unmounts on "ok" and on 403; on 401 the page is leaving for sign-in.
    if (result.status === "ok") return onSaved();
    if (result.status === "forbidden") return onForbidden();
    if (result.status === "auth") return;
    setBusy(false);
    if (result.status === "invalid") {
      const server = {
        tax: result.fields.includes("tax_number") ? "taxNumberInvalid" : undefined,
        address: result.fields.includes("billing_address") ? "billingAddressInvalid" : undefined,
      };
      if (server.tax || server.address) return showErrors(server);
    }
    if (result.status === "closed") return setProblem("closed");
    // The answer may be lost after the save: the card asks what the server has (RV-35).
    setProblem("failed");
    onFailed();
  }

  return (
    <form
      noValidate
      aria-label={t("formTitle")}
      onSubmit={(event) => void onSubmit(event)}
      className="flex flex-col gap-4"
    >
      <Field label={t("taxNumber")} error={message(errors.tax)}>
        <Input
          ref={taxRef}
          name="taxNumber"
          dir="ltr"
          autoComplete="off"
          maxLength={TAX_NUMBER_MAX_LENGTH}
          value={taxNumber}
          onChange={(event) => setTaxNumber(event.target.value)}
          autoFocus
        />
      </Field>
      <Field label={t("billingAddress")} hint={t("appliesNext")} error={message(errors.address)}>
        <Input
          ref={addressRef}
          name="billingAddress"
          dir="auto"
          autoComplete="street-address"
          maxLength={BILLING_ADDRESS_MAX_LENGTH}
          value={billingAddress}
          onChange={(event) => setBillingAddress(event.target.value)}
        />
      </Field>
      {problem ? <Alert tone="error">{t(problem)}</Alert> : null}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={busy}>
          {t("save")}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          {t("cancel")}
        </Button>
      </div>
    </form>
  );
}

const BADGES = { approved: "success", pending: "warning", none: "neutral" } as const;

function Contract({ contract }: { contract: CompanyContract }) {
  const t = useTranslations("merchantCompany.contract");
  return (
    <>
      <Badge tone={BADGES[contract.state]} className="self-start">
        {t(contract.state)}
      </Badge>
      {contract.state === "approved" ? (
        <KeyValue
          items={[
            { term: t("terms"), value: t("days", { count: contract.paymentTermsDays }) },
            { term: t("limit"), value: <Money millimes={contract.creditLimitMillimes} /> },
            { term: t("cod"), value: t("codWeekly") },
            ...(contract.approvedAt
              ? [
                  {
                    term: t("approvedOn"),
                    value: <DateTime value={contract.approvedAt} style="date" />,
                  },
                ]
              : []),
          ]}
        />
      ) : (
        <p className="text-sm text-muted">{t("closed")}</p>
      )}
      <div className="mt-auto">
        <More href="/pro/releves">{t("link")}</More>
      </div>
    </>
  );
}

function Count({ text, href, link }: { text: string; href: string; link: string }) {
  return (
    <>
      <p className="font-display text-xl font-bold">{text}</p>
      <div className="mt-auto">
        <More href={href}>{link}</More>
      </div>
    </>
  );
}
