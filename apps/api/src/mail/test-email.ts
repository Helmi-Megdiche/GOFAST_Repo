import { randomUUID } from "node:crypto";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { z } from "zod";
import { type Config, requireEmail } from "../config.ts";
import type { Db } from "../db/index.ts";
import { BrevoEmailSender } from "./brevo.ts";
import { CappedEmailSender } from "./capped.ts";
import { MailHeldError, NotSentError, ProviderRefusal } from "./not-sent.ts";

const templates = { fr: fr.apiEmail.test, ar: ar.apiEmail.test, en: en.apiEmail.test } as const;

/**
 * CLX4: `<address> [fr|ar|en]`, one test e-mail through the same sender as the worker (it counts under the daily limit). Prints what
 * happened, never the key; answers the exit code.
 */
export async function runTestEmail(
  args: readonly string[],
  config: Config,
  db: Db,
  print: (line: string) => void,
  transport: typeof fetch = fetch,
): Promise<number> {
  const [to, lang = "fr", ...rest] = args;
  if (!to || !z.email().safeParse(to).success || !(lang in templates) || rest.length > 0) {
    print("usage: test-email <address> [fr|ar|en]");
    return 1;
  }
  const email = requireEmail(config);
  if (!email) {
    print("EMAIL_PROVIDER is fake: nothing would be sent");
    return 1;
  }
  const locale = lang as keyof typeof templates;
  const sender = new CappedEmailSender(db, new BrevoEmailSender(email, transport), {
    dailyLimit: email.dailyLimit,
  });
  try {
    await sender.send({ to, ...templates[locale], lang: locale, kind: "code", ref: randomUUID() });
  } catch (error) {
    // a held e-mail that the provider did not refuse is the daily limit's: this process has no pause
    const reason =
      error instanceof ProviderRefusal
        ? error.reason
        : error instanceof MailHeldError
          ? "quota"
          : error instanceof NotSentError
            ? "message refused"
            : "unknown";
    print(`not sent: ${reason}`);
    return 1;
  }
  print("accepted by Brevo");
  return 0;
}
