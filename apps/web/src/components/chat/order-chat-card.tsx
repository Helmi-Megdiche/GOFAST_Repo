"use client";

import {
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type Ref,
  type ReactNode,
} from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Alert, Button, Card, Field, Icon, Ltr, Textarea } from "@fastgo/ui";
import { DateTime } from "@/components/money";
import { connectAccountLive } from "@/lib/api/live";
import type { OrderSpace } from "@/lib/account/order-space";
import { ordersPort } from "@/lib/data";
import {
  CHAT_MAX_LENGTH,
  NO_CHAT,
  type ChatMessageView,
  type OrderChatView,
  type SendChatRefusal,
  type SendChatResult,
} from "@/lib/data/chat";
import { watchOrderChat, type ChatWatchState } from "@/lib/data/chat-watch";
import { getSession } from "@/lib/data/session";

type SendError = SendChatRefusal | "required";
/** A text sent and not confirmed: its Idempotency-Key, and the messages known before it, which are not it. */
type Attempt = { text: string; key: string; known: ReadonlySet<string> };

/**
 * ESP-07 (mockup C03 "Contacter le livreur"): the chat with the driver of one order, for /compte and
 * /pro. See watchOrderChat for when it is read. `orderStatus` and `driverState` say when to read it
 * again: the chat opens and closes with the delivery.
 */
export function OrderChatCard({
  code,
  space,
  orderStatus,
  driverState,
  openRef,
  onShown,
}: {
  code: string;
  space: OrderSpace;
  orderStatus: string;
  driverState: string | null;
  /** Android app (AC13): its driver row opens the chat, when the card is there. */
  openRef?: Ref<() => void>;
  onShown?: (shown: boolean) => void;
}) {
  const t = useTranslations("driverChat");
  const titleId = useId();
  /** `now` is when it was received: the day a message is compared to. */
  const [{ view, stale, now }, setChat] = useState<ChatWatchState & { now: number }>({
    view: null,
    stale: false,
    now: 0,
  });
  /** Null until the first answer: a chat with messages starts open. */
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<SendError | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  /** The messages this card sent: the thread may not show them yet. */
  const sentIds = useRef<string[]>([]);
  const busy = useRef(false);
  const watch = useRef<ReturnType<typeof watchOrderChat> | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const opened = useRef(false);
  const marked = useRef<string | null>(null);

  useEffect(() => {
    const started = watchOrderChat({
      read: async () => {
        const session = getSession();
        return session ? ordersPort().getOrderChat(session, code) : NO_CHAT;
      },
      publish: (state) => {
        setChat({ ...state, now: Date.now() });
        const first = state.view;
        if (first) setExpanded((known) => known ?? first.messages.length > 0);
      },
      connect: ordersPort().kind === "api" ? connectAccountLive : null,
      doc: document,
    });
    watch.current = started;
    return () => started.stop();
  }, [code]);

  // Read again when the order starts or ends its delivery, or the driver view changes.
  const seen = useRef({ orderStatus, driverState });
  useEffect(() => {
    const before = seen.current;
    // No driver view (not read yet, or not in transit) is not a change of it.
    const driver = driverState ?? before.driverState;
    seen.current = { orderStatus, driverState: driver };
    if (
      orderStatus !== before.orderStatus ||
      (before.driverState !== null && driver !== before.driverState)
    )
      watch.current?.refresh();
  }, [orderStatus, driverState]);

  useEffect(() => {
    if (expanded && opened.current) title.current?.focus();
  }, [expanded]);

  useEffect(() => {
    const last = view?.messages.at(-1)?.id;
    const session = getSession();
    if (!expanded || !view?.unread || !last || !session) return;
    if (document.visibilityState === "hidden" || marked.current === last) return;
    marked.current = last;
    // Not retried: the badge stays right, and the next new message marks them all.
    ordersPort()
      .readOrderChat(session, code, last)
      .catch(() => undefined);
  }, [expanded, view, code]);

  const shown =
    view !== null && (view.state === "open" || view.messages.length > 0 || draft.trim() !== "");
  useEffect(() => onShown?.(shown), [shown, onShown]);
  useImperativeHandle(openRef, () => () => {
    opened.current = true;
    setExpanded(true);
    title.current?.focus();
  });

  // The answer was lost but the message is in the thread: it was sent, so it is not offered again.
  if (
    attempt &&
    !sending &&
    view?.messages.some(
      (m) => m.from === "customer" && m.text === attempt.text && !attempt.known.has(m.id),
    )
  ) {
    setAttempt(null);
    setError(null);
    // What was typed since stays.
    if (draft.trim() === attempt.text) setDraft("");
  }

  if (!view) return null;
  const open = view.state === "open";
  const unsent = !open && draft.trim() !== "";
  if (!shown) return null;

  if (!expanded) {
    return (
      <Button
        variant="secondary"
        fullWidth
        aria-expanded={false}
        onClick={() => {
          opened.current = true;
          setExpanded(true);
        }}
      >
        <Icon name="msg" />
        {t("open")}
        {view.unread > 0 ? (
          <>
            <span
              aria-hidden="true"
              className="min-w-5 rounded-full bg-solid px-1.5 text-center text-2xs leading-5 text-white"
            >
              <Ltr>{view.unread}</Ltr>
            </span>
            <span className="sr-only">
              {t.rich("unread", { count: () => <Ltr>{view.unread}</Ltr> })}
            </span>
          </>
        ) : null}
      </Button>
    );
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const session = getSession();
    if (busy.current || !session) return;
    const text = draft.trim();
    if (!text) return setError("required");
    busy.current = true;
    setSending(true);
    setError(null);
    // The same text again is a retry, with its key; `write` drops the attempt when the text changes.
    const current: Attempt =
      attempt?.text === text
        ? attempt
        : {
            text,
            key: crypto.randomUUID(),
            known: new Set([...view.messages.map((m) => m.id), ...sentIds.current]),
          };
    setAttempt(current);
    let result: SendChatResult = "failed";
    try {
      result = await ordersPort().sendOrderChatMessage(session, code, text, current.key);
    } catch {
      // Said as any failed send; the same key is used again.
    }
    busy.current = false;
    setSending(false);
    if (typeof result === "object") {
      sentIds.current.push(result.sentId);
      setAttempt(null);
      // What was typed while it was on its way stays.
      setDraft((now) => (now.trim() === text ? "" : now));
    } else setError(result);
    // After a failure too: the message may be there, only its answer lost.
    watch.current?.refresh();
  };
  const write = (text: string) => {
    setDraft(text);
    setError(null);
    // Another text, or the field cleared: what is written next is a new message, with a new key.
    if (!sending) setAttempt((last) => (last?.text === text.trim() ? last : null));
  };

  return (
    <Card as="section" aria-labelledby={titleId} className="flex min-w-0 flex-col gap-3">
      <h2 ref={title} id={titleId} tabIndex={-1} className="text-h4 break-words">
        {view.driverFirstName
          ? t.rich("title", { name: () => <bdi>{view.driverFirstName}</bdi> })
          : t("titleNoName")}
      </h2>
      {open ? <p className="text-sm text-muted">{t("hint")}</p> : null}
      {stale ? <Alert tone="warning">{t("stale")}</Alert> : null}
      <Thread view={view} space={space} now={now} labelledBy={titleId} />
      {open ? (
        <form noValidate onSubmit={submit} className="flex flex-col gap-2">
          <Field
            label={t("label")}
            error={error ? <span role="alert">{t(`error.${error}`)}</span> : undefined}
          >
            <Textarea
              value={draft}
              maxLength={CHAT_MAX_LENGTH}
              rows={3}
              dir="auto"
              onChange={(event) => write(event.target.value)}
            />
          </Field>
          {/* aria-disabled, not disabled: the focus stays on the button. */}
          <Button type="submit" aria-disabled={sending || undefined} className="self-end">
            {sending ? t("sending") : t("send")}
          </Button>
        </form>
      ) : (
        <>
          <p className="border-t border-line pt-3 text-sm text-muted">{t("closed")}</p>
          {unsent ? (
            <div className="flex flex-col gap-1 text-sm">
              <p role="alert" className="font-medium text-danger">
                {t("error.chatClosed")}
              </p>
              <p
                dir="auto"
                className="rounded-md border border-dashed border-line p-3 wrap-anywhere whitespace-pre-line text-ink"
              >
                {draft}
              </p>
            </div>
          ) : null}
        </>
      )}
    </Card>
  );
}

/** The messages, oldest first: my side at the end of the line, the driver at the start. */
function Thread({
  view,
  space,
  now,
  labelledBy,
}: {
  view: OrderChatView;
  space: OrderSpace;
  now: number;
  labelledBy: string;
}) {
  const t = useTranslations("driverChat");
  const box = useRef<HTMLDivElement>(null);
  /** The height before the next message: from it, whether the reader is at the newest one, and stays there. */
  const height = useRef(0);
  const count = view.messages.length;
  const newest = view.messages.at(-1);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    // The position is read now, not kept from the last scroll event, which comes a frame late. My own message is always shown.
    const atEnd = height.current - el.scrollTop - el.clientHeight < 24;
    if (atEnd || newest?.from === "customer") el.scrollTop = el.scrollHeight;
    height.current = el.scrollHeight;
  }, [newest?.id, newest?.from]);

  const hasEarlier = view.messages.some((m) => m.earlier);
  const firstNow = view.messages.findIndex((m) => !m.earlier);
  const divider = (text: string) => (
    <li className="flex items-center gap-2 text-2xs font-semibold text-muted">
      <span aria-hidden="true" className="h-px flex-1 bg-line" />
      <span className="text-center">{text}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-line" />
    </li>
  );

  return (
    <>
      {count === 0 && view.state === "open" ? (
        <p className="text-sm text-muted">{t("empty")}</p>
      ) : null}
      <div
        ref={box}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        aria-labelledby={labelledBy}
        // Reachable so that the keyboard can scroll it.
        tabIndex={count > 0 ? 0 : undefined}
        onScroll={(event) => {
          height.current = event.currentTarget.scrollHeight;
        }}
        className="max-h-80 overflow-y-auto"
      >
        <ol className="flex flex-col gap-2">
          {view.messages.map((message, index) => (
            <Line
              key={message.id}
              message={message}
              space={space}
              now={now}
              before={
                hasEarlier && index === 0 && message.earlier
                  ? divider(t("earlier"))
                  : hasEarlier && index === firstNow
                    ? divider(t("current"))
                    : null
              }
            />
          ))}
          {hasEarlier && firstNow === -1 && view.state === "open" ? divider(t("current")) : null}
        </ol>
      </div>
    </>
  );
}

function Line({
  message,
  space,
  now,
  before,
}: {
  message: ChatMessageView;
  space: OrderSpace;
  now: number;
  before: ReactNode;
}) {
  const t = useTranslations("driverChat");
  const locale = useLocale() as Locale;
  const mine = message.from === "customer";
  const today = formatDate(message.sentAtUtc, locale, "date") === formatDate(now, locale, "date");

  return (
    <>
      {before}
      <li className={`flex flex-col gap-0.5 ${mine ? "items-end" : "items-start"}`}>
        <p className="text-2xs text-muted">
          <b className="font-semibold">
            {t(mine ? (space === "merchant" ? "team" : "you") : "driver")}
          </b>{" "}
          <DateTime value={message.sentAtUtc} style={today ? "time" : "dateTime"} />
        </p>
        <p
          dir="auto"
          className={`max-w-[85%] rounded-lg border px-3 py-2 text-sm wrap-anywhere whitespace-pre-line text-ink ${
            mine ? "border-orange-border bg-orange-light" : "border-line bg-fill-subtle"
          }`}
        >
          {message.text}
        </p>
      </li>
    </>
  );
}
