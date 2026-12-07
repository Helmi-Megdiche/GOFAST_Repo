"use client";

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
import { createApiClient, fetchMe, signOutStaff, type ApiClient } from "@/lib/api";
import { afterSignOut, type SessionState } from "@/lib/session-state";
import type { Me } from "@/lib/sign-in";

type State = SessionState;

type Value = {
  state: State;
  client: ApiClient;
  /** Ask again (the retry button). */
  reload: () => void;
  /** After a sign-in: the answer is the person. */
  setMe: (me: Me | null) => void;
  /** DELETE /v1/sessions, then forget the person; false (and the person is kept) when the server session may still be alive. */
  signOut: () => Promise<boolean>;
  /** The last sign-out did not happen: the screen says the service does not answer. */
  signOutFailed: boolean;
};

const SessionContext = createContext<Value | null>(null);

export function SessionProvider({
  children,
  client: given,
}: {
  children: ReactNode;
  client?: ApiClient;
}) {
  const client = useMemo(() => given ?? createApiClient(), [given]);
  const [state, setState] = useState<State>({ phase: "loading" });
  const [signOutFailed, setSignOutFailed] = useState(false);
  const live = useRef(true);

  // The state starts as `loading`, so the first read sets nothing before it answers.
  const read = useCallback(() => {
    void fetchMe(client).then((answer) => {
      if (!live.current) return;
      if (answer.status === "me") setState({ phase: "ready", me: answer.me });
      else if (answer.status === "none") setState({ phase: "ready", me: null });
      else setState({ phase: "error" });
    });
  }, [client]);
  const reload = useCallback(() => {
    setState({ phase: "loading" });
    read();
  }, [read]);

  useEffect(() => {
    live.current = true;
    read();
    return () => {
      live.current = false;
    };
  }, [read]);

  const value = useMemo<Value>(
    () => ({
      state,
      client,
      reload,
      setMe: (me) => setState({ phase: "ready", me }),
      signOutFailed,
      signOut: async () => {
        const next = afterSignOut(state, await signOutStaff(client));
        setSignOutFailed(next.failed);
        if (!next.failed) setState(next.state);
        return !next.failed;
      },
    }),
    [state, client, reload, signOutFailed],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Value {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession needs a SessionProvider");
  return value;
}
