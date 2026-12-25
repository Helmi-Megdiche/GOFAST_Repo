"use client";

import { useTranslations } from "next-intl";
import { useLoader } from "@/components/account/use-loader";
import { merchantPort } from "@/lib/data";
import { useSession } from "@/lib/data/use-session";

const Title = ({ children }: { children: React.ReactNode }) => (
  <h1 className="min-w-0 text-d2 wrap-anywhere">{children}</h1>
);

/**
 * P01's heading: the company's name (PRO-01). The generic title stands in while it is read, when the
 * read fails, and for anybody who is not an admin of a company (H5), for whom nothing is asked.
 */
export function CompanyTitle() {
  const t = useTranslations("account.pro");
  const session = useSession();
  if (session?.kind !== "merchant" || session.role !== "admin") return <Title>{t("title")}</Title>;
  return <CompanyName fallback={t("title")} />;
}

function CompanyName({ fallback }: { fallback: string }) {
  const { state } = useLoader((session) => merchantPort().getCompany(session), "pro-home-company");
  return <Title>{state.status === "ready" ? <bdi>{state.data.legalName}</bdi> : fallback}</Title>;
}
