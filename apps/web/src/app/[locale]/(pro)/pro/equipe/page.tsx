import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { TeamView } from "@/components/pro/team-view";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/equipe", "proTeam", { noindex: true });

/** P07 (MER6, PRO-01): the people of the company. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("team");
  return (
    <>
      <h1 id="team-title" tabIndex={-1} className="text-d2 outline-none">
        {t("title")}
      </h1>
      <RequireSession kind="merchant">
        <TeamView />
      </RequireSession>
    </>
  );
}
