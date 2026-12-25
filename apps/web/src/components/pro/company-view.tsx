"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Badge, Card, Icon, KeyValue, Ltr } from "@fastgo/ui";
import { useLoader, type Loaded } from "@/components/account/use-loader";
import { DateTime, Money } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { merchantPort } from "@/lib/data";
import type { CompanyContract, CompanyProfile } from "@/lib/data/company";
import { AdminOnly } from "./admin-only";
import { LoadError, Loading } from "./load-state";

/**
 * PRO-01: the company account, read only (staff change it, DR13). Four reads, each in its own card:
 * one failing leaves the others. For the company's admins (H5).
 */
export function CompanyView() {
  const t = useTranslations("merchantCompany");
  return <AdminOnly message={t("adminOnly")}>{() => <Company />}</AdminOnly>;
}

function Company() {
  const t = useTranslations("merchantCompany");
  const company = useLoader((session) => merchantPort().getCompany(session), "company-profile");
  const contract = useLoader((session) => merchantPort().getContract(session), "company-contract");
  const team = useLoader((session) => merchantPort().listMembers(session), "company-team");
  const points = useLoader((session) => merchantPort().listPoints(session), "company-points");

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Section name="legal" title={t("legal.title")} read={company}>
        {(data) => <Legal company={data} />}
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

function Legal({ company }: { company: CompanyProfile }) {
  const t = useTranslations("merchantCompany.legal");
  return (
    <>
      <KeyValue
        items={[
          { term: t("name"), value: <span className="break-words">{company.legalName}</span> },
          {
            term: t("taxNumber"),
            value: company.taxNumber ? (
              <Ltr mono className="break-all">
                {company.taxNumber}
              </Ltr>
            ) : (
              <span className="text-muted">{t("noTaxNumber")}</span>
            ),
          },
          { term: t("since"), value: <DateTime value={company.createdAt} style="date" /> },
        ]}
      />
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
