"use client";

import { useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import {
  Accordion,
  Button,
  Card,
  Chip,
  ChipNav,
  Container,
  Icon,
  Input,
  Section,
} from "@fastgo/ui";
import { featureAvailable } from "@/components/account/feature-available";
import { PageHero } from "@/components/page-hero";
import { Link } from "@/i18n/navigation";
import { profilePort } from "@/lib/data";
import type { Faq, FaqQuestionCode, FaqTopic } from "@/lib/data/faq";
import type { Terms } from "@/lib/data/ports";

function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

/**
 * A question's words; an answer not written yet shows [RÉPONSE]. Also read by the Android app's help screen.
 * `invoicesShown`: the reader has an invoices screen, so the answer may send them there.
 * `terms`: the times of the catalog; null while not read, and the sentences then have no number.
 */
export function useFaqText({
  invoicesShown,
  terms,
}: {
  invoicesShown: boolean;
  terms: Terms | null;
}) {
  const t = useTranslations("help");
  const p = useTranslations("placeholders");
  return {
    questionOf: (code: FaqQuestionCode) => t(`questions.${code}.q`),
    answerOf: (code: FaqQuestionCode, answered: boolean) => {
      if (!answered) return p("answer");
      if (code === "invoice" && invoicesShown) return t("questions.invoice.aWithSpace");
      if (code === "price")
        return terms
          ? t("questions.price.a", { minutes: terms.quoteValidityMinutes })
          : t("questions.price.aPlain");
      if (code === "damaged")
        return terms
          ? t("questions.damaged.a", { hours: terms.claimReportDelayHours })
          : t("questions.damaged.aPlain");
      return t(`questions.${code}.a`);
    },
  };
}

/** Help (FE-05, W06-Aide): search box, topics, questions. Answers not written yet show [RÉPONSE]. */
export function HelpCenter({
  faq,
  terms: given,
}: {
  faq: Faq;
  /** A promise on the API: the page does not wait for the catalog. */
  terms: Terms | null | Promise<Terms | null>;
}) {
  const t = useTranslations("help");
  const searchId = useId();
  const [topic, setTopic] = useState<FaqTopic>(faq.topics[0]!);
  const [query, setQuery] = useState("");
  // Not Suspense: it would replace the search box while the reader types in it.
  const [read, setRead] = useState<Terms | null>(null);
  useEffect(() => {
    if (!(given instanceof Promise)) return;
    let active = true;
    void given.then((terms) => {
      if (active) setRead(terms);
    });
    return () => {
      active = false;
    };
  }, [given]);
  const terms = given instanceof Promise ? read : given;

  const { questionOf, answerOf } = useFaqText({
    invoicesShown: featureAvailable(profilePort(), "invoices"),
    terms,
  });

  const search = normalize(query.trim());
  const visible = faq.questions.filter((question) =>
    search
      ? normalize(
          `${questionOf(question.code)} ${answerOf(question.code, question.answered)}`,
        ).includes(search)
      : question.topic === topic,
  );

  return (
    <>
      <PageHero title={t("title")}>
        <div className="relative max-w-[560px]">
          <label htmlFor={searchId} className="sr-only">
            {t("searchLabel")}
          </label>
          <Icon
            name="search"
            className="pointer-events-none absolute inset-y-0 start-3 my-auto text-muted"
          />
          <Input
            id={searchId}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("searchLabel")}
            className="ps-10"
          />
        </div>
      </PageHero>

      <Section compact>
        <Container className="flex flex-col gap-8 md:flex-row">
          <ChipNav label={t("topicsLabel")} className="md:w-60 md:shrink-0">
            {faq.topics.map((code) => {
              // A theme with no question is not offered; merchants have their own page instead.
              if (!faq.questions.some((question) => question.topic === code))
                return code === "merchants" ? (
                  <Chip key={code} as={Link} href="/commercants">
                    {t(`topics.${code}`)}
                  </Chip>
                ) : null;
              return (
                <Chip
                  key={code}
                  aria-pressed={!search && code === topic}
                  onClick={() => {
                    setQuery("");
                    setTopic(code);
                  }}
                >
                  {t(`topics.${code}`)}
                </Chip>
              );
            })}
          </ChipNav>

          <div className="flex min-w-0 flex-1 flex-col gap-2">
            {visible.length === 0 ? (
              <p role="status" className="text-muted">
                {t("noResult")}
              </p>
            ) : (
              visible.map((question, index) => (
                <Accordion
                  key={question.code}
                  summary={questionOf(question.code)}
                  open={index === 0 && !search ? true : undefined}
                >
                  {answerOf(question.code, question.answered)}
                </Accordion>
              ))
            )}
            <Card tone="flat" className="mt-2 flex flex-wrap items-center justify-between gap-3">
              <span className="font-semibold">{t("notFound.title")}</span>
              <Button as={Link} href="/contact" variant="secondary" size="sm" className="text-sm">
                {t("notFound.cta")}
              </Button>
            </Card>
          </div>
        </Container>
      </Section>
    </>
  );
}
