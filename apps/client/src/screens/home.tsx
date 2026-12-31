import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Button, Card, cn, Icon, Logo, Ltr } from "@fastgo/ui";
import { OrderStatusBadge } from "@/components/account/order-status";
import { ArrivalTime } from "@/components/arrival-time";
import { AddressCombobox } from "@/components/order/address-combobox";
import { WaitingNotice } from "@/components/recurring/waiting-notice";
import { Link } from "@/i18n/navigation";
import { addressBookPort, homePort, ordersPort } from "@/lib/data";
import type { SavedAddress, SavedRecipient } from "@/lib/data/address-book";
import type { HomeDashboard } from "@/lib/data/ports";
import type { Session } from "@/lib/data/session";
import type { OrderStatus } from "@/lib/data/states";
import { useSession } from "@/lib/data/use-session";
import { emptyDraft, loadDraft, updateDraft } from "@/lib/order/draft";
import { seedFromSavedRecipient } from "@/lib/order/saved";
import { Heading } from "~/components/heading";
import { UNDER_CLOCK } from "~/components/screen-header";
import { forgetDestination, writeDestination } from "~/lib/destination";
import { frequentRecipients } from "~/lib/frequent";
import { mayWriteDraft, prepareSender } from "~/lib/prepare-sender";
import { useStatusBarOnNavy } from "~/lib/status-bar";
import { useName } from "~/lib/use-name";
import type { AddressSuggestion } from "@fastgo/ui/address";

/** AC05. */
export function HomeScreen() {
  const t = useTranslations("clientApp.home");
  const words = useTranslations();
  const locale = useLocale();
  const session = useSession();
  const first = useName(session).split(/\s+/)[0] ?? "";
  const book = useBook(session);
  useStatusBarOnNavy();
  return (
    <>
      <header
        key={locale}
        className={cn(
          "flex flex-col gap-4 bg-inverse px-4 pt-[calc(1rem+var(--inset-top))] pb-14 text-on-inverse",
          UNDER_CLOCK,
        )}
      >
        <div className="flex items-center justify-between">
          <Logo variant="on-dark" alt={words("driverApp.logoAlt")} className="h-9" />
          {session ? (
            <Link
              href="/compte/notifications"
              aria-label={words("push.metaTitle")}
              className="-me-2 flex size-12 items-center justify-center text-on-inverse"
            >
              <Icon name="bell" size="lg" />
            </Link>
          ) : null}
        </div>
        <div className="flex flex-col gap-1">
          <Heading className="font-display text-2xl font-bold">
            {first ? t("greetingName", { name: first }) : t("greeting")}
          </Heading>
          <p className="text-base">{t("where")}</p>
        </div>
      </header>
      <div className="relative -mt-10 flex flex-col gap-5 px-4 pb-5">
        <SendCard session={session} saved={book?.addresses[0] ?? null} book={book?.addresses} />
        {session ? (
          <>
            <WaitingNotice space="customer" />
            <InProgress key={session.accountId} session={session} />
            <Frequent session={session} book={book} />
          </>
        ) : (
          <Card className="flex flex-col gap-4">
            <p>{t("signedOut")}</p>
            <Button as={Link} href="/connexion" size="lg" fullWidth>
              {words("auth.signIn.submit")}
            </Button>
          </Card>
        )}
      </div>
    </>
  );
}

type Book = { addresses: SavedAddress[]; recipients: SavedRecipient[] };

/** The address book, or null while it is read and when nobody is signed in. A failed read: empty. */
function useBook(session: Session | null | undefined): Book | null {
  const [read, setRead] = useState<{ id: string; book: Book } | null>(null);
  const id = session?.accountId;
  useEffect(() => {
    if (!session) return;
    let gone = false;
    const show = (book: Book) => {
      if (!gone) setRead({ id: session.accountId, book });
    };
    addressBookPort()
      .list(session)
      .then(show, () => show({ addresses: [], recipients: [] }));
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one read per person
  }, [id]);
  return read && read.id === id ? read.book : null;
}

function SendCard({
  session,
  saved,
  book,
}: {
  session: Session | null | undefined;
  saved: SavedAddress | null;
  book: SavedAddress[] | undefined;
}) {
  const t = useTranslations("clientApp.home");
  const words = useTranslations();
  const locale = useLocale();
  const navigate = useNavigate();
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<AddressSuggestion | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft] = useState(() => loadDraft());
  useEffect(forgetDestination, []);

  const from = draft?.sender.address;
  const label = from && (from.text || (from.pin ? words("order.address.pinText") : ""));
  const match = label ? book?.find((item) => item.text === label) : saved;
  const departure = !session
    ? null
    : match
      ? t("from", { label: match.label, address: match.text })
      : label
        ? t("fromAddress", { address: label })
        : null;

  async function fromHere() {
    if (!session || busy) return;
    setBusy(true);
    await prepareSender(session);
    void navigate(`/${locale}/commander/expediteur`);
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const typed = text.trim();
    if (busy) return;
    setBusy(true);
    if (typed !== "")
      await writeDestination({ text: typed, picked: picked?.text === text ? picked : null });
    void navigate(`/${locale}/commander`);
  }

  return (
    <Card className="flex flex-col gap-3">
      {departure ? (
        <button
          type="button"
          onClick={() => void fromHere()}
          className="flex min-h-12 cursor-pointer items-center gap-2 text-start text-sm text-muted"
        >
          <Icon name="pin" />
          <span className="min-w-0 flex-1 truncate">{departure}</span>
        </button>
      ) : null}
      <form onSubmit={(event) => void send(event)} className="flex flex-col gap-3">
        <div className="relative">
          <span className="pointer-events-none absolute start-3 top-3.5 z-10 text-muted">
            <Icon name="search" />
          </span>
          <AddressCombobox
            aria-label={words("order.recipient.address")}
            placeholder={words("order.recipient.address")}
            autoComplete="off"
            maxLength={200}
            className="h-12 ps-11"
            value={text}
            hasMap={undefined}
            onType={(next) => {
              setText(next);
              setPicked(null);
            }}
            onPick={(suggestion) => {
              setText(suggestion.text);
              setPicked(suggestion);
            }}
          />
        </div>
        <Button type="submit" size="lg" fullWidth aria-disabled={busy || undefined}>
          {words("cmd.continue")}
        </Button>
      </form>
    </Card>
  );
}

/** How far along the bar is; decorative, the badge says the status. */
const PROGRESS: Partial<Record<OrderStatus, string>> = {
  received: "w-1/12",
  confirmed: "w-1/4",
  assigned: "w-5/12",
  pickup_failed: "w-5/12",
  picked_up: "w-7/12",
  in_transit: "w-3/4",
};

function InProgress({ session }: { session: Session }) {
  const t = useTranslations("clientApp.home");
  const words = useTranslations();
  const [attempt, setAttempt] = useState(0);
  const [rows, setRows] = useState<HomeDashboard["inProgress"] | "failed" | null>(null);
  useEffect(() => {
    let gone = false;
    homePort()
      .getDashboard(session)
      .then(
        (dashboard) => {
          if (gone) return;
          const newest = [...dashboard.inProgress].sort((a, b) =>
            b.createdAt.localeCompare(a.createdAt),
          );
          setRows(newest.slice(0, 3));
        },
        () => {
          if (!gone) setRows("failed");
        },
      );
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one read per person and retry
  }, [attempt]);

  if (rows === "failed")
    return (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" className="text-sm text-muted">
          {t("failed")}
        </p>
        <Button
          variant="secondary"
          className="min-h-12"
          onClick={() => {
            setRows(null);
            setAttempt((n) => n + 1);
          }}
        >
          {words("order.service.retry")}
        </Button>
      </div>
    );
  return rows?.map((row) => (
    <Link
      key={row.code}
      href={`/compte/commandes/${row.code}`}
      data-inverse
      className="flex flex-col gap-3 rounded-xl border border-hero-edge bg-hero p-4 text-on-inverse"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm">
          {t.rich("inProgress", { code: () => <Ltr mono>{row.code}</Ltr> })}
        </p>
        <OrderStatusBadge
          status={row.status}
          returning={row.returning}
          failed={row.deliveryFailed}
        />
      </div>
      <div className="flex flex-wrap items-end justify-between gap-3">
        {row.etaUtc && !row.returning && !row.deliveryFailed ? (
          <p className="font-display text-[32px] leading-tight font-bold">
            <ArrivalTime value={row.etaUtc} from={row.etaFromUtc} />
          </p>
        ) : (
          <span />
        )}
        <span className="ms-auto flex items-center gap-1 text-sm font-medium">
          {words("orders.list.track")}
          <Icon name="cr" size="sm" />
        </span>
      </div>
      {row.returning ? null : (
        <div aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-white/20">
          <div className={cn("h-full rounded-full bg-orange", PROGRESS[row.status])} />
        </div>
      )}
    </Link>
  ));
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0]!.toUpperCase())
    .join("");

function Frequent({ session, book }: { session: Session; book: Book | null }) {
  const t = useTranslations("clientApp.home");
  const locale = useLocale();
  const navigate = useNavigate();
  const [rows, setRows] = useState<{ recipientName: string }[] | null>(null);
  useEffect(() => {
    let gone = false;
    ordersPort()
      .listOrders(
        session,
        { filter: "all", month: null, q: "", page: 1 },
        { bounded: true, pageSize: 100 },
      )
      .then(
        (page) => {
          if (!gone) setRows(page.rows);
        },
        // The book's own order then.
        () => {
          if (!gone) setRows([]);
        },
      );
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one read per person
  }, [session.accountId]);

  // One order per visit: a second tap would push /commander twice, and Back would not leave it.
  const started = useRef(false);

  if (!book || !rows) return null;
  const start = () => void navigate(`/${locale}/commander`);

  async function sendTo(recipient: SavedRecipient) {
    if (started.current) return;
    started.current = true;
    if (mayWriteDraft()) await seedFromSavedRecipient(recipient);
    start();
  }

  function sendToNew() {
    if (started.current) return;
    started.current = true;
    if (mayWriteDraft()) updateDraft((draft) => ({ ...draft, recipient: emptyDraft().recipient }));
    start();
  }

  return (
    <section aria-labelledby="frequent" className="flex flex-col gap-3">
      <h2 id="frequent" className="text-sm font-medium">
        {t("frequent")}
      </h2>
      <ul className="grid grid-cols-3 gap-2">
        {frequentRecipients(book.recipients, rows).map((recipient, index) => (
          <Tile
            key={recipient.id}
            mark={initials(recipient.name)}
            accent={index === 0}
            title={<bdi>{recipient.name}</bdi>}
            text={<bdi>{recipient.address}</bdi>}
            onClick={() => void sendTo(recipient)}
          />
        ))}
        <Tile
          mark={<Icon name="plus" />}
          title={t("newTitle")}
          text={t("newText")}
          onClick={sendToNew}
        />
      </ul>
    </section>
  );
}

function Tile({
  mark,
  accent,
  title,
  text,
  onClick,
}: {
  mark: ReactNode;
  accent?: boolean;
  title: ReactNode;
  text: ReactNode;
  onClick: () => void;
}) {
  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={onClick}
        className="flex h-full w-full cursor-pointer flex-col items-start gap-1 rounded-xl border border-line bg-surface p-3 text-start"
      >
        <span
          aria-hidden="true"
          className={cn(
            "mb-1 flex size-9 items-center justify-center rounded-full text-xs font-semibold",
            accent ? "bg-orange text-navy-deep" : "bg-fill text-ink",
          )}
        >
          {mark}
        </span>
        <span className="w-full truncate text-sm font-semibold">{title}</span>
        {/* The text's own direction: a French address in the Arabic app is cut at its end, not at its start. */}
        <span className="flex w-full text-xs text-muted">
          <span dir="auto" className="truncate">
            {text}
          </span>
        </span>
      </button>
    </li>
  );
}
