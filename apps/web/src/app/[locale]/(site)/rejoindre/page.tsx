import { AuthCard } from "@/components/auth/auth-card";
import { JoinTeam } from "@/components/auth/join-team";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/rejoindre", "joinTeam", { noindex: true });

/** SEC2 (PRO-01): where the invitation SMS sends a person. The address is the same for everyone. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return (
    <AuthCard wide>
      <JoinTeam />
    </AuthCard>
  );
}
