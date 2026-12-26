import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { Accordion, Button, Icon } from "@fastgo/ui";
import { ClaimsList } from "@/components/account/claims-list";
import { useFaqText } from "@/components/help/help-center";
import { useTerms } from "@/components/order/use-catalog";
import { Link } from "@/i18n/navigation";
import { getFaq, type Faq } from "@/lib/data/faq";
import { useSession } from "@/lib/data/use-session";
import { Page } from "~/components/page";

const HEADING = "px-4 pt-3 pb-2 text-xs font-semibold text-muted";

/** AC18, "Aide et réclamations", for everyone. No "Appeler": GOFAST has given no number yet. */
export function HelpScreen() {
  const t = useTranslations();
  const session = useSession();
  const terms = useTerms();
  const { questionOf, answerOf } = useFaqText({ invoicesShown: true, terms });
  const [faq, setFaq] = useState<Faq | null>(null);
  useEffect(() => {
    let gone = false;
    void getFaq().then((next) => {
      if (!gone) setFaq(next);
    });
    return () => {
      gone = true;
    };
  }, []);
  return (
    <Page title={t("clientApp.help.title")}>
      <div className="p-4">
        <Button as={Link} href="/contact" variant="secondary" size="lg" fullWidth>
          <Icon name="msg" />
          {t("clientApp.help.write")}
        </Button>
      </div>
      {session ? (
        <section aria-labelledby="requests-title">
          <h2 id="requests-title" className={HEADING}>
            {t("clientApp.help.requests")}
          </h2>
          <ClaimsList key={session.accountId} space="customer" look="rows" />
        </section>
      ) : null}
      <section aria-labelledby="faq-title">
        <h2 id="faq-title" className={HEADING}>
          {t("footer.faq")}
        </h2>
        <div className="flex flex-col bg-surface [&>details]:rounded-none [&>details]:border-x-0 [&>details]:border-t-0 [&>details]:p-4 [&>details>summary]:min-h-8 [&>details>summary]:text-sm">
          {faq?.questions.map((question) => (
            <Accordion key={question.code} summary={questionOf(question.code)}>
              {answerOf(question.code, question.answered)}
            </Accordion>
          ))}
        </div>
      </section>
      {/* Sticky, not fixed: at the end of the page it stands below the last question. */}
      <div className="pointer-events-none sticky bottom-0 mt-auto flex justify-end px-4 pt-3 pb-[calc(1rem+var(--inset-bottom))]">
        {session ? (
          <Button
            as={Link}
            href="/compte/reclamations/nouvelle"
            size="lg"
            className="pointer-events-auto"
          >
            <Icon name="plus" />
            {t("claims.list.new")}
          </Button>
        ) : (
          <Button as={Link} href="/connexion" size="lg" className="pointer-events-auto">
            {t("auth.signIn.submit")}
          </Button>
        )}
      </div>
    </Page>
  );
}
