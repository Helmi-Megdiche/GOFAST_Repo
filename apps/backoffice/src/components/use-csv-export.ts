import { useRef, useState } from "react";
import type { ApiClient } from "@/lib/api";
import { saveCsv } from "./save-file";
import { useSession } from "./session";
import { useMounted } from "./use-mounted";

export type ExportOutcome = "none" | "failed" | "truncated";

/** What a walk through every page of a list answers. */
type Collected<T> =
  | { status: "ok"; items: T[]; truncated: boolean }
  | { status: "unauthorized" | "forbidden" | "notFound" | "rejected" | "unavailable" };

/**
 * What the export buttons of the lists share: one export at a time, the file of every page, or an error and no file. A 401 asks the
 * session to read again, as the list does.
 *
 * The screen must key the button on its filters (not on the page shown): an export of filters the person has left then ends on a button
 * that is gone, and saves nothing.
 */
export function useCsvExport() {
  const { client, reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ExportOutcome>("none");
  // A ref, not the state: two clicks in the same tick must not start two exports.
  const running = useRef(false);
  const mounted = useMounted();

  async function run<T>(
    collect: (client: ApiClient) => Promise<Collected<T>>,
    file: (items: T[]) => { text: string; name: string },
  ) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setOutcome("none");
    try {
      const answer = await collect(client);
      if (!mounted.current) return;
      if (answer.status === "unauthorized") return reload();
      if (answer.status !== "ok") return setOutcome("failed");
      const { text, name } = file(answer.items);
      saveCsv(text, name);
      setOutcome(answer.truncated ? "truncated" : "none");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return { busy, outcome, run };
}
