import type { NotificationPrefs } from "./accounts";

/**
 * What one request came to: saved (with what the server holds, when it said), refused, the answer was lost
 * (the server may have saved it), or the person has left (GH-143: the queue stops, or the next request
 * would write on the next person's account).
 */
export type PrefsSendResult = boolean | "unknown" | "left" | NotificationPrefs;

/** The flags of `to` that are not those of `from`. */
const differ = (from: NotificationPrefs, to: NotificationPrefs): Partial<NotificationPrefs> =>
  Object.fromEntries(
    (Object.keys(to) as (keyof NotificationPrefs)[])
      .filter((k) => from[k] !== to[k])
      .map((k) => [k, to[k]]),
  );

const same = (a: NotificationPrefs, b: NotificationPrefs) => Object.keys(differ(a, b)).length === 0;

/**
 * The notification toggles on a real API (GH-20, 20-d). A request carries only the flags the person changed
 * since the last saved state (BO-18): a page open since before an agreement was withdrawn elsewhere must not
 * give it back. The queue keeps the wanted state, sends one request at a time, and after each answer sends
 * once more if the wanted state moved on. A refusal puts the toggles back to the last saved state. A lost
 * answer (RV-35) is not a refusal: the server may have saved it, so the queue asks `refresh` and shows what
 * the server says.
 */
export function createPrefsQueue(options: {
  initial: NotificationPrefs;
  send: (changes: Partial<NotificationPrefs>) => Promise<PrefsSendResult>;
  /** What the server holds now. Asked after a lost answer. */
  refresh?: () => Promise<NotificationPrefs>;
  /** The wanted state, for the checkboxes. */
  onState: (prefs: NotificationPrefs) => void;
  /** Once per burst: true when the last request was saved, false when one failed. */
  onResult?: (ok: boolean) => void;
}) {
  let onResult = options.onResult ?? (() => {});
  let saved = { ...options.initial };
  let wanted = { ...options.initial };
  let running: Promise<void> | null = null;

  async function run() {
    let ok = true;
    while (!same(saved, wanted)) {
      const snapshot = { ...wanted };
      const changes = differ(saved, snapshot);
      const result: PrefsSendResult = await options.send(changes).catch(() => false);
      if (result === "left") {
        running = null;
        return;
      }
      if (result === true || typeof result === "object") {
        const server = result === true ? snapshot : result;
        // A click made since the request left is kept; every other flag is what the server holds.
        wanted = { ...server, ...differ(snapshot, wanted) };
        saved = { ...server };
        options.onState(wanted);
        ok = true;
        continue;
      }
      let known: NotificationPrefs | null = null;
      if (result === "unknown" && options.refresh) {
        known = await options.refresh().catch(() => null);
      }
      if (known) {
        // The server's word replaces the saved copy. A click made while we asked is kept, with the changes
        // still unsaved; a flag the person never touched is the server's.
        const clicked = differ(snapshot, wanted);
        const mine =
          Object.keys(clicked).length > 0 ? { ...differ(saved, wanted), ...clicked } : {};
        ok = same(known, { ...known, ...changes });
        saved = { ...known };
        wanted = { ...known, ...mine };
        options.onState(wanted);
        continue;
      }
      ok = false;
      wanted = { ...saved };
      options.onState(wanted);
      break;
    }
    running = null;
    onResult(ok);
  }

  return {
    /** Swaps the result callback (a component keeps it current after each render). */
    setOnResult(fn: (ok: boolean) => void) {
      onResult = fn;
    },
    set(key: keyof NotificationPrefs, value: boolean) {
      wanted = { ...wanted, [key]: value };
      options.onState(wanted);
      if (!running && !same(saved, wanted)) running = run();
    },
    wanted: () => ({ ...wanted }),
    /** Resolves when nothing is in flight (tests). */
    async idle() {
      while (running) await running;
    },
  };
}
