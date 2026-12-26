import { useEffect, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Avatar, Button, cn, Icon, Ltr, useTheme, type IconName } from "@fastgo/ui";
import { CloseAccountDialog } from "@/components/account/close-account-dialog";
import { Link, useRouter } from "@/i18n/navigation";
import { addressBookPort, profilePort } from "@/lib/data";
import { isIndividual, type Session } from "@/lib/data/session";
import { useSession } from "@/lib/data/use-session";
import { Heading } from "~/components/heading";
import { UNDER_CLOCK } from "~/components/screen-header";
import { appSession } from "~/lib/app-session";
import { useName } from "~/lib/use-name";

const ROW =
  "flex min-h-16 w-full items-center gap-3 border-b border-line px-4 py-2 text-start text-ink no-underline";

function RowBody({
  icon,
  title,
  detail,
}: {
  icon: IconName;
  title: ReactNode;
  detail?: ReactNode;
}) {
  return (
    <>
      <span className="flex size-10 flex-none items-center justify-center rounded-full bg-fill-subtle">
        <Icon name={icon} />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="text-sm font-semibold">{title}</span>
        {detail ? <span className="text-xs text-muted">{detail}</span> : null}
      </span>
    </>
  );
}

/** The book's row, with the number saved once it is known; a failed read shows none. */
function AddressRow({ session }: { session: Session }) {
  const t = useTranslations();
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let gone = false;
    addressBookPort()
      .list(session)
      .then(
        (book) => {
          if (!gone) setCount(book.addresses.length + book.recipients.length);
        },
        () => {},
      );
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per person (keyed)
  }, []);
  return (
    <Link href="/compte/adresses" className={ROW}>
      <RowBody
        icon="pin"
        title={t("addressBook.title")}
        detail={count === null ? undefined : t("clientApp.account.savedCount", { count })}
      />
    </Link>
  );
}

/** ESP-02, R105, APP-06: the website's dialog; once closed, the sign-in, wherever the person is by then. */
function CloseRow({ session }: { session: Session }) {
  const t = useTranslations("profile.account");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={`${ROW} cursor-pointer`}>
        <RowBody
          icon="x"
          title={<span className="text-danger">{t("close")}</span>}
          detail={t("text")}
        />
      </button>
      <CloseAccountDialog
        session={session}
        open={open}
        onClose={() => setOpen(false)}
        // No announceSession: a guarded page the person went to would add itself as ?next=, for whoever signs in next.
        onClosed={() => router.replace("/connexion")}
      />
    </>
  );
}

/** AC19. */
export function AccountScreen() {
  const t = useTranslations();
  const locale = useLocale();
  const session = useSession();
  const name = useName(session);
  const { choice } = useTheme();
  const [leaving, setLeaving] = useState(false);

  return (
    <div className="flex flex-1 flex-col">
      <header
        className={cn(
          "flex items-center gap-3 bg-surface px-4 pt-[calc(1rem+var(--inset-top))] pb-4",
          UNDER_CLOCK,
        )}
      >
        {session && name ? <Avatar name={name} tone="orange" size="lg" /> : null}
        <div className="flex min-w-0 flex-col">
          <Heading key={name} className="truncate text-xl font-semibold">
            {session && name ? <bdi>{name}</bdi> : t("clientApp.tabs.account")}
          </Heading>
          {session?.maskedPhone ? (
            <Ltr className="self-start text-sm text-muted">{session.maskedPhone}</Ltr>
          ) : null}
        </div>
      </header>
      {session ? null : (
        <div className="bg-surface px-4 pb-4">
          <Button as={Link} href="/connexion" size="lg" fullWidth>
            {t("auth.signIn.submit")}
          </Button>
        </div>
      )}
      <ul className="mt-2 flex flex-col bg-surface">
        {session ? (
          <li>
            <Link href="/compte/notifications" className={ROW}>
              <RowBody icon="bell" title={t("push.metaTitle")} />
            </Link>
          </li>
        ) : null}
        {session ? (
          <li>
            <AddressRow key={session.accountId} session={session} />
          </li>
        ) : null}
        <li>
          <Link href="/compte/apparence" className={ROW}>
            <RowBody icon="bolt" title={t("theme.title")} detail={t(`theme.${choice}`)} />
          </Link>
        </li>
        <li>
          <Link href="/compte/langue" className={ROW}>
            <RowBody
              icon="globe"
              title={t("profile.language.title")}
              detail={t(`profile.language.names.${locale}`)}
            />
          </Link>
        </li>
        <li>
          <Link href="/compte/reclamations" className={ROW}>
            <RowBody icon="info" title={t("clientApp.help.title")} />
          </Link>
        </li>
        <li>
          <Link href="/legal/confidentialite" className={ROW}>
            <RowBody icon="shield" title={t("clientApp.account.privacy")} />
          </Link>
        </li>
        {session ? (
          <li>
            <button
              type="button"
              aria-disabled={leaving || undefined}
              onClick={() => {
                if (leaving) return;
                setLeaving(true);
                void appSession()
                  .signOut()
                  .finally(() => setLeaving(false));
              }}
              className={`${ROW} cursor-pointer`}
            >
              <RowBody icon="logout" title={t("clientApp.account.signOut")} />
            </button>
          </li>
        ) : null}
        {session && isIndividual(session) && profilePort().closeAvailable ? (
          <li>
            <CloseRow key={session.accountId} session={session} />
          </li>
        ) : null}
      </ul>
    </div>
  );
}
