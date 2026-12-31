"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useLoader } from "@/components/account/use-loader";
import { AuthRequiredError } from "@/lib/api/errors";
import { merchantMoneyPort, merchantPort, orderImportPort } from "@/lib/data";
import type {
  ImportProblem,
  ImportRequest,
  ImportResult,
  OrderImportReport,
} from "@/lib/data/order-import";
import type { Catalog } from "@/lib/data/ports";
import type { Session } from "@/lib/data/session";
import type { PickupPoint } from "@/lib/data/team";
import { useSession } from "@/lib/data/use-session";
import { ImportForm, emptyForm, type FormValues } from "./import-form";
import { ImportDone, ImportReportView } from "./import-report";
import type { ImportPhase } from "./import-screen";
import { LoadError, Loading } from "./load-state";
import { signInAgain } from "./parts";

export type ImportSetup = {
  session: Session;
  zones: Catalog["zones"];
  points: PickupPoint[];
  /** Why payment on account is not offered; null when it is, or when nothing could be read. */
  accountBlock: "contractRequired" | "invoiceOverdue" | "creditLimitReached" | null;
  /** Preselects payment on account: the balance allows it, or for a `user`, who reads none, the contract is approved. */
  accountAllowed: boolean;
  /** R104: false while no contract is approved (no COD, few orders); true too when it could not be read. */
  contractApproved: boolean;
};

/** A failed read of the points or the balance leaves the form usable; a lost session does not. */
function optional<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return promise.catch((error: unknown) => {
    if (error instanceof AuthRequiredError) throw error;
    return fallback;
  });
}

export function ImportFlow(props: { phase: ImportPhase; setPhase: (phase: ImportPhase) => void }) {
  const t = useTranslations("merchantImport");
  const { state, reload } = useLoader(async (session): Promise<ImportSetup> => {
    const admin = session.role === "admin";
    const [zones, points, balance, approved] = await Promise.all([
      orderImportPort().zones(),
      optional(merchantPort().listPoints(session), []),
      // H5: the balance is the admins'. A `user` asks for none; the server checks R211.
      admin ? optional(merchantMoneyPort().creditBalance(session), null) : null,
      // Asked now: the session's copy may be older than an approval. The terms are the admins' (H5).
      optional(merchantPort().accountAllowed(session), null),
    ]);
    const status = balance?.account_payment;
    return {
      session,
      zones,
      points,
      accountBlock:
        approved === false ? "contractRequired" : status && status !== "allowed" ? status : null,
      accountAllowed: admin ? status === "allowed" : approved === true,
      contractApproved: approved !== false,
    };
  }, "merchant-import");

  if (state.status === "loading") return <Loading>{t("loading")}</Loading>;
  if (state.status === "error") {
    return <LoadError title={t("loadError")} retry={t("retry")} onRetry={reload} />;
  }
  return <Flow setup={state.data} {...props} />;
}

/** What the screen says above the form or the report. */
export type Notice = {
  problems: ImportProblem[];
  other: "tooMany" | "keyReused" | "forbidden" | "checkFailed" | null;
};
const NONE: Notice = { problems: [], other: null };

type Checked = { request: ImportRequest; report: OrderImportReport };

/**
 * R202: a real send whose answer the merchant has not seen, with its key and its bytes. The copy in this
 * module outlives the page: a merchant who opens another page of the space finds the send again and
 * retries it with the same key. In memory only (the file is never stored), so a reload loses it.
 */
type Unanswered = { userId: string; key: string; request: ImportRequest; checked: Checked };
let leftBehind: Unanswered | null = null;

function Flow({
  setup,
  phase,
  setPhase,
}: {
  setup: ImportSetup;
  phase: ImportPhase;
  setPhase: (phase: ImportPhase) => void;
}) {
  const t = useTranslations("merchantImport");
  const locale = useLocale();
  const session = useSession() ?? setup.session;
  const [values, setValues] = useState<FormValues>(() => emptyForm(setup));
  const [found] = useState(() => (leftBehind?.userId === session.userId ? leftBehind : null));
  const [checked, setChecked] = useState<Checked | null>(found?.checked ?? null);
  const [done, setDone] = useState<OrderImportReport | null>(null);
  const [notice, setNotice] = useState<Notice>(NONE);
  const [busy, setBusy] = useState<"checking" | "creating" | null>(null);
  const [lost, setLost] = useState(found !== null);
  const running = useRef(false);
  const unsent = useRef<Unanswered | null>(found);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    if (found) setPhase("report");
    return () => {
      mounted.current = false;
    };
  }, [found, setPhase]);

  function keep(send: Unanswered | null) {
    unsent.current = send;
    // An answer that comes after the page was left was not seen: the send stays to be retried.
    if (send || mounted.current) leftBehind = send;
  }

  // R202: leaving the site while a send has no answer would lose its key.
  useEffect(() => {
    if (!lost && busy !== "creating") return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [lost, busy]);

  /** One call at a time: a double click sends once. */
  async function once(kind: "checking" | "creating", work: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(kind);
    try {
      await work();
    } finally {
      running.current = false;
      setBusy(null);
    }
  }

  /** null: the answer is unknown. "auth": on the way to sign-in. */
  async function call(request: ImportRequest, key: string): Promise<ImportResult | "auth" | null> {
    try {
      return await orderImportPort().send(session, request, key);
    } catch (error) {
      if (!(error instanceof AuthRequiredError)) return null;
      if (!mounted.current) return "auth";
      signInAgain(locale);
      return "auth";
    }
  }

  async function dryRun(request: ImportRequest, after: ImportProblem[] = []) {
    const result = await call(request, crypto.randomUUID());
    if (result === "auth") return;
    if (result?.status === "ok") {
      setChecked({ request, report: result.report });
      setNotice({ problems: after, other: null });
      setPhase("report");
      return;
    }
    setNotice(
      result === null
        ? { problems: [], other: "checkFailed" }
        : result.status === "refused"
          ? { problems: result.problems, other: null }
          : { problems: [], other: result.status },
    );
    setPhase("form");
  }

  const check = (request: ImportRequest) =>
    once("checking", async () => {
      setNotice(NONE);
      await dryRun(request);
    });

  const create = () =>
    once("creating", async () => {
      if (!checked) return;
      // A new key for a new send; the same one, with the same bytes, after a lost answer.
      const pending: Unanswered = unsent.current ?? {
        userId: session.userId,
        checked,
        key: crypto.randomUUID(),
        request: {
          ...checked.request,
          dryRun: false,
          acceptedTotalMillimes: checked.report.total_millimes,
          acceptedFees: checked.report.announced_fees ?? undefined,
        },
      };
      keep(pending);
      const retry = lost;
      setNotice(NONE);
      const result = await call(pending.request, pending.key);
      // The page was left: the send stays in `leftBehind`, and its retry gives the answer.
      if (result === "auth" || !mounted.current) return;
      if (result === null) {
        setLost(true);
        return;
      }
      if (result.status === "ok") {
        keep(null);
        setLost(false);
        setDone(result.report);
        setPhase("done");
        return;
      }
      // A limit, a right or a key conflict says nothing about an earlier send: its key is kept (RV-39).
      if (retry && result.status !== "refused") {
        setNotice({ problems: [], other: result.status });
        return;
      }
      // A refusal of the file means that no order exists under this key: the API answers the report otherwise.
      keep(null);
      setLost(false);
      if (result.status !== "refused") {
        setNotice({ problems: [], other: result.status });
        if (result.status === "keyReused") setPhase("form");
        return;
      }
      // The price or a fee changed: a fresh check of the same file, and the merchant clicks again.
      if (result.problems.some(({ code }) => code === "quoteChanged" || code === "feesChanged")) {
        await dryRun(checked.request, result.problems);
        return;
      }
      setNotice({ problems: result.problems, other: null });
      setPhase("form");
    });

  const restart = () => {
    keep(null);
    setChecked(null);
    setDone(null);
    setLost(false);
    setNotice(NONE);
    setValues((current) => ({ ...current, file: null }));
    setPhase("form");
  };

  const status =
    busy === "checking"
      ? t("verifying")
      : busy === "creating"
        ? t("creating")
        : phase === "report" && checked
          ? t("statusChecked", {
              ready: checked.report.valid_count,
              refused: checked.report.refused_count,
            })
          : phase === "done" && done
            ? t("statusDone", { count: done.valid_count })
            : "";

  return (
    <div className="flex flex-col gap-4">
      <p role="status" className="sr-only">
        {status}
      </p>
      {phase === "form" ? (
        <ImportForm
          setup={setup}
          values={values}
          setValues={setValues}
          notice={notice}
          busy={busy !== null}
          onCheck={check}
        />
      ) : null}
      {phase === "report" && checked ? (
        <ImportReportView
          report={checked.report}
          notice={notice}
          busy={busy !== null}
          lost={lost}
          onCreate={create}
          onChangeFile={restart}
        />
      ) : null}
      {phase === "done" && done ? <ImportDone report={done} onAnother={restart} /> : null}
    </div>
  );
}
