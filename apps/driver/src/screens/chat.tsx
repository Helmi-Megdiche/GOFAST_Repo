import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button, Icon, Ltr, Textarea, cn } from "@fastgo/ui";
import { BackArrow, TitleBar } from "@/components/title-bar";
import { hasChat, useChats } from "@/components/chat-provider";
import { Time } from "@/components/format";
import { useMissions } from "@/components/missions-provider";
import { MissionGate, useBase, useRouteMission } from "@/components/pickup-parts";
import type { ChatMessage, Mission } from "@/lib/data";

const MAX_TEXT = 500;

function useVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const read = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, []);
  return visible;
}

function Messages({ messages }: { messages: ChatMessage[] }) {
  const t = useTranslations("driverApp.chat");
  return (
    <ol className="flex flex-col gap-3">
      {messages.map((message) => {
        const mine = message.from === "driver";
        return (
          <li
            key={message.id}
            // The margin keeps a message brought into view above the composer.
            className={cn(
              "flex min-w-0 scroll-mb-40 flex-col gap-1",
              mine ? "items-end" : "items-start",
            )}
          >
            <p className="text-xs text-muted">
              <span className="font-semibold">{mine ? t("you") : t("customer")}</span>{" "}
              <Time value={message.sentAt} />
            </p>
            {/* Plain text only: never a link, never markup. */}
            <p
              dir="auto"
              className={cn(
                "max-w-[85%] rounded-xl border px-3 py-2 wrap-anywhere whitespace-pre-line",
                mine ? "border-orange bg-orange-light" : "border-line bg-surface",
              )}
            >
              {message.text}
            </p>
          </li>
        );
      })}
    </ol>
  );
}

function Composer({ missionId }: { missionId: string }) {
  const t = useTranslations("driverApp.chat");
  const { composer, write, send } = useChats();
  const { text, sending, error } = composer(missionId);
  const field = useRef<HTMLTextAreaElement>(null);
  const id = useId();

  async function submit(event: FormEvent) {
    event.preventDefault();
    await send(missionId);
    field.current?.focus();
  }

  return (
    // Sticky at the bottom, the button beside the field: it stays visible above the keyboard and the system bar.
    <form
      noValidate
      onSubmit={(event) => void submit(event)}
      className="sticky bottom-0 flex flex-col gap-1.5 border-t border-line bg-surface px-4 pt-3 pb-[calc(0.75rem+var(--inset-bottom))]"
    >
      <label htmlFor={id} className="text-xs font-medium text-ink">
        {t("label")}
      </label>
      <div className="flex items-end gap-2">
        <Textarea
          ref={field}
          id={id}
          rows={2}
          maxLength={MAX_TEXT}
          dir="auto"
          value={text}
          readOnly={sending}
          invalid={error !== null}
          aria-describedby={error === null ? undefined : `${id}-error`}
          onChange={(event) => write(missionId, event.target.value)}
          className="min-h-[54px]! flex-1 resize-none!"
        />
        <Button type="submit" size="lg" className="flex-none px-4!" disabled={sending}>
          {sending ? t("sending") : t("send")}
        </Button>
      </div>
      {error === null ? null : (
        <p id={`${id}-error`} role="alert" className="flex gap-1.5 text-sm font-medium text-danger">
          <Icon name="warn" size="sm" />
          <span>{t(`error.${error}`)}</span>
        </p>
      )}
    </form>
  );
}

function Closed({ missionId }: { missionId: string }) {
  const t = useTranslations("driverApp.chat");
  const unsent = useChats().composer(missionId).text;
  return (
    <>
      <Alert tone="info" className="mx-4 text-start">
        {t("closed")}
      </Alert>
      {unsent.trim() === "" ? null : (
        <div className="flex flex-col gap-1.5 px-4 text-sm">
          <p role="alert" className="font-medium text-danger">
            {t("error.chatClosed")}
          </p>
          <p
            dir="auto"
            className="rounded-lg border border-dashed border-line p-3 wrap-anywhere whitespace-pre-line text-ink"
          >
            {unsent}
          </p>
        </div>
      )}
    </>
  );
}

function Thread({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.chat");
  const { view, markRead } = useChats();
  const { chat, stale } = view(mission.id);
  const visible = useVisible();
  const open = chat?.state === "open";
  const lastId = chat?.messages.at(-1)?.id;

  // Read while this screen is shown and visible; the provider asks once per last id.
  useEffect(() => {
    if (visible && open && lastId !== undefined) void markRead(mission.id);
  }, [visible, open, lastId, chat, markRead, mission.id]);

  // A new message is brought into view; the page stays where it is when it already is.
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (lastId !== undefined)
      log.current?.querySelector("li:last-child")?.scrollIntoView({ block: "nearest" });
  }, [lastId]);

  if (chat?.state === "closed") return <Closed missionId={mission.id} />;
  return (
    <>
      <div className="flex flex-col gap-2 px-4">
        <p className="text-sm">{t("who")}</p>
        <p className="flex gap-2 rounded-lg bg-warning-light px-3 py-2 text-sm font-semibold text-warning">
          <Icon name="warn" />
          <span>{t("hint")}</span>
        </p>
        {stale ? (
          <p role="status" className="text-sm text-muted">
            {t("stale")}
          </p>
        ) : null}
      </div>
      <div
        ref={log}
        role="log"
        aria-live="polite"
        aria-label={t("title")}
        className="flex-1 px-4 py-4"
      >
        {chat === null ? (
          <p className="text-center text-muted">{t("loading")}</p>
        ) : chat.messages.length === 0 ? (
          <p className="text-center text-muted">{t("empty")}</p>
        ) : (
          <Messages messages={chat.messages} />
        )}
      </div>
      {open ? <Composer missionId={mission.id} /> : null}
    </>
  );
}

/** `missions/:id/messages` (XC4, ESP-07): the chat with the person who ordered, while the delivery is under way. No mockup: AL09's style. */
export function ChatScreen() {
  const t = useTranslations("driverApp.chat");
  const tp = useTranslations("driverApp.pickup");
  const locale = useLocale();
  const base = useBase();
  const { id, mission } = useRouteMission();
  const { duty, delivery } = useMissions();
  // Before the first read: loading, or the read failed.
  if (duty === null) return <MissionGate mission={mission}>{() => null}</MissionGate>;
  const under = mission && hasChat(mission) && delivery.finished(id) === null ? mission : null;
  return (
    <div className="flex flex-1 flex-col gap-3 pt-4">
      <div className="flex flex-col gap-1 px-4">
        <TitleBar
          focusKey="chat"
          back={
            under === null ? (
              <BackArrow to={base} label={tp("back")} />
            ) : (
              <BackArrow to={`/${locale}/missions/${id}`} label={t("back")} />
            )
          }
        >
          {t("title")}
        </TitleBar>
        {under === null ? null : <Ltr mono>{under.trackingCode}</Ltr>}
      </div>
      {under === null ? <Closed missionId={id} /> : <Thread mission={under} />}
    </div>
  );
}
