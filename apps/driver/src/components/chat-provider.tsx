import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useMissions } from "@/components/missions-provider";
import { chatPort, type ChatRefusal, type Mission, type MissionChat } from "@/lib/data";
import { POLL_MS } from "@/lib/poll";

/** XC4: the live event of a message in the chat of one of the driver's missions (packages/contract/schemas/live.yaml). */
export const DRIVER_MESSAGE_EVENT = "driver.message";

export type ChatView = {
  /** null while it was never read. */
  chat: MissionChat | null;
  /** The last read failed. */
  stale: boolean;
};
export type ChatComposer = {
  text: string;
  sending: boolean;
  error: ChatRefusal | "required" | null;
};
type Draft = ChatComposer & {
  /** The Idempotency-Key of the last text sent: kept for a retry of the same text. */
  attempt: { text: string; key: string } | null;
};

const NO_VIEW: ChatView = { chat: null, stale: false };
const NO_DRAFT: Draft = { text: "", sending: false, error: null, attempt: null };

type ChatsState = {
  /** The chats of the driver's accepted and arrived delivery missions, by mission id. */
  views: ReadonlyMap<string, ChatView>;
  view(missionId: string): ChatView;
  composer(missionId: string): ChatComposer;
  write(missionId: string, text: string): void;
  send(missionId: string): Promise<void>;
  /** Marks the chat read up to its last message, once per last id. */
  markRead(missionId: string): Promise<void>;
};

// The default is "no chat": a screen rendered alone (tests) shows none.
const ChatsContext = createContext<ChatsState>({
  views: new Map(),
  view: () => NO_VIEW,
  composer: () => NO_DRAFT,
  write: () => undefined,
  send: () => Promise.resolve(),
  markRead: () => Promise.resolve(),
});

export const useChats = () => useContext(ChatsContext);

export const hasChat = (mission: Mission) =>
  mission.kind === "delivery" && (mission.status === "accepted" || mission.status === "arrived");

/**
 * ESP-07: the one reader of the chats, under `MissionsProvider`. Each chat of a delivery under way is read at start, when its mission
 * appears, after the channel's `ready` or `resync` and on `driver.message`; while the channel is down (or the last read failed) also
 * with the poll. One read at a time per mission; an event during a read causes one more. Everything is in memory only.
 */
export function ChatProvider({ children }: { children: ReactNode }) {
  const { missions, live, subscribeLive } = useMissions();
  const [views, setViews] = useState<ReadonlyMap<string, ChatView>>(new Map());
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map());
  const ids = missions.filter(hasChat).map((m) => m.id);
  const list = ids.join(" ");
  // What the callbacks below read between two renders.
  const box = useRef({
    wanted: new Set<string>(),
    running: new Set<string>(),
    again: new Set<string>(),
    stale: new Set<string>(),
    sending: new Set<string>(),
    marked: new Map<string, string>(),
  });
  const viewsRef = useRef(views);
  const draftsRef = useRef(drafts);
  useEffect(() => {
    viewsRef.current = views;
    draftsRef.current = drafts;
  });

  const patchDraft = useCallback((id: string, patch: Partial<Draft>) => {
    const next = new Map(draftsRef.current);
    next.set(id, { ...(next.get(id) ?? NO_DRAFT), ...patch });
    draftsRef.current = next;
    setDrafts(next);
  }, []);

  const patchView = useCallback((id: string, change: (view: ChatView) => ChatView) => {
    setViews((previous) => new Map(previous).set(id, change(previous.get(id) ?? NO_VIEW)));
  }, []);

  const read = useCallback(
    async (id: string) => {
      if (!box.current.wanted.has(id)) return;
      if (box.current.running.has(id)) {
        box.current.again.add(id);
        return;
      }
      box.current.running.add(id);
      do {
        box.current.again.delete(id);
        const chat = await chatPort()
          .read(id)
          .catch(() => null);
        // The mission may be over by now: its answer is dropped.
        if (!box.current.wanted.has(id)) break;
        if (chat === null) box.current.stale.add(id);
        else box.current.stale.delete(id);
        patchView(id, (view) =>
          chat === null ? { ...view, stale: true } : { chat, stale: false },
        );
      } while (box.current.again.has(id));
      box.current.running.delete(id);
      box.current.again.delete(id);
    },
    [patchView],
  );

  useEffect(() => {
    const next = new Set(list === "" ? [] : list.split(" "));
    const added = [...next].filter((id) => !box.current.wanted.has(id));
    const gone = [...box.current.wanted].filter((id) => !next.has(id));
    box.current.wanted = next;
    for (const id of gone) {
      box.current.stale.delete(id);
      box.current.marked.delete(id);
    }
    // A microtask, so no state is set inside the effect body itself.
    queueMicrotask(() => {
      if (gone.length > 0) {
        const without = <T,>(map: ReadonlyMap<string, T>) =>
          new Map([...map].filter(([id]) => box.current.wanted.has(id)));
        setViews(without);
        setDrafts(without);
      }
      for (const id of added) void read(id);
    });
  }, [list, read]);

  useEffect(
    () =>
      subscribeLive((signal) => {
        if (signal.type === "sync") box.current.wanted.forEach((id) => void read(id));
        else if (signal.name === DRIVER_MESSAGE_EVENT) {
          const id = signal.data.mission_id;
          if (typeof id === "string") void read(id);
        }
      }),
    [subscribeLive, read],
  );

  useEffect(() => {
    // With the channel up only a chat whose last read failed is asked again.
    const again = () =>
      box.current.wanted.forEach((id) => {
        if (!live || box.current.stale.has(id)) void read(id);
      });
    const onVisible = () => {
      if (document.visibilityState === "visible") again();
    };
    const timer = window.setInterval(again, POLL_MS);
    window.addEventListener("focus", again);
    window.addEventListener("storage", again);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", again);
      window.removeEventListener("storage", again);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [live, read]);

  const write = useCallback(
    (id: string, text: string) => patchDraft(id, { text, error: null }),
    [patchDraft],
  );

  const send = useCallback(
    async (id: string) => {
      if (box.current.sending.has(id)) return;
      const draft = draftsRef.current.get(id) ?? NO_DRAFT;
      const text = draft.text.trim();
      if (text === "") {
        patchDraft(id, { error: "required" });
        return;
      }
      const attempt =
        draft.attempt?.text === text ? draft.attempt : { text, key: crypto.randomUUID() };
      box.current.sending.add(id);
      patchDraft(id, { attempt, sending: true, error: null });
      const result = await chatPort()
        .send(id, text, attempt.key)
        .catch(() => ({ ok: false, reason: "failed" }) as const);
      box.current.sending.delete(id);
      if (!box.current.wanted.has(id)) return;
      if (result.ok) {
        patchDraft(id, { ...NO_DRAFT });
        const sent = { id: result.id, from: "driver", text, sentAt: result.sentAt } as const;
        patchView(id, (view) =>
          view.chat === null || view.chat.messages.some((m) => m.id === sent.id)
            ? view
            : { ...view, chat: { ...view.chat, messages: [...view.chat.messages, sent] } },
        );
      } else {
        patchDraft(id, { sending: false, error: result.reason });
      }
      if (result.ok || result.reason === "chatClosed" || result.reason === "chatFull")
        void read(id);
    },
    [patchDraft, patchView, read],
  );

  const markRead = useCallback(
    async (id: string) => {
      const last = viewsRef.current.get(id)?.chat?.messages.at(-1)?.id;
      if (last === undefined || box.current.marked.get(id) === last) return;
      box.current.marked.set(id, last);
      const done = await chatPort()
        .markRead(id, last)
        .catch(() => false);
      if (!done) {
        // Asked again after the next read.
        box.current.marked.delete(id);
        return;
      }
      patchView(id, (view) =>
        view.chat?.messages.at(-1)?.id === last
          ? { ...view, chat: { ...view.chat, unread: 0 } }
          : view,
      );
      // A read asked before the mark could bring the old count back.
      void read(id);
    },
    [patchView, read],
  );

  const value = useMemo(
    () => ({
      views,
      view: (id: string) => views.get(id) ?? NO_VIEW,
      composer: (id: string) => drafts.get(id) ?? NO_DRAFT,
      write,
      send,
      markRead,
    }),
    [views, drafts, write, send, markRead],
  );
  return <ChatsContext value={value}>{children}</ChatsContext>;
}
