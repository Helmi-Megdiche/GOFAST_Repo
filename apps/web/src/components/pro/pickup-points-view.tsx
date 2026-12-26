"use client";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, Dialog, Icon } from "@fastgo/ui";
import {
  AddressForm,
  type AddressValues,
  type SaveOutcome,
} from "@/components/account/address-form";
import { useLoader } from "@/components/account/use-loader";
import { usesApi } from "@/lib/api/domains";
import { merchantPort, sharedAuthPort } from "@/lib/data";
import type { Session } from "@/lib/data/session";
import type { PickupPoint } from "@/lib/data/team";
import { useSession } from "@/lib/data/use-session";
import { attempt } from "./attempt";
import { LoadError, Loading } from "./load-state";

/** The lengths of PickupPointInput in the contract. */
const LIMITS = { label: 120, text: 300, landmark: 300 };

/**
 * P06 (MER6, PRO-03, EX12): the company's pickup points. Every member reads them; only an admin sees
 * the write buttons. The list is never copied into component state: every change reloads it.
 */
export function PickupPointsView() {
  const t = useTranslations("pickupPoints");
  const { state, reload } = useLoader(
    (session) =>
      merchantPort()
        .listPoints(session)
        .then((points) => ({ session, points })),
    "points",
  );

  if (state.status === "loading") return <Loading>{t("loading")}</Loading>;
  if (state.status === "error") {
    return <LoadError title={t("error.title")} retry={t("error.retry")} onRetry={reload} />;
  }
  return <Points session={state.data.session} points={state.data.points} reload={reload} />;
}

function Points({
  session,
  points,
  reload,
}: {
  session: Session;
  points: PickupPoint[];
  reload: () => void;
}) {
  const t = useTranslations("pickupPoints");
  const tErrors = useTranslations("apiErrors");
  const locale = useLocale();
  const isAdmin = useSession()?.role === "admin";
  // "new", a point id being edited, or nothing.
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<PickupPoint | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const focusTitle = () => document.getElementById("pickup-points-title")?.focus();
  const settingDefault = useRef(false);

  /** 403: the role changed elsewhere. Ask who we are again, so the write buttons go (RV-33). */
  function refused() {
    setEditing(null);
    setNotice(null);
    setProblem(tErrors("ACCESS_DENIED"));
    void sharedAuthPort().refreshSession().then(reload);
  }

  function gone() {
    setEditing(null);
    setProblem(null);
    setNotice(t("gone"));
    reload();
    focusTitle();
  }

  async function save(values: AddressValues): Promise<SaveOutcome> {
    const port = merchantPort();
    const result = await attempt(locale, () =>
      editing === "new" || editing === null
        ? port.createPoint(session, values)
        : port.updatePoint(session, editing, values),
    );
    switch (result.status) {
      case "ok":
        setEditing(null);
        setProblem(null);
        setNotice(t("form.saved"));
        reload();
        focusTitle();
        return { status: "ok" };
      case "auth":
        return { status: "auth" };
      case "invalid":
        return { status: "invalid", fields: result.fields };
      case "forbidden":
        refused();
        return { status: "gone" };
      case "notFound":
        gone();
        return { status: "gone" };
      default:
        // The answer may be lost after the save: the list shows what the server has (RV-35).
        reload();
        return { status: "failed" };
    }
  }

  async function makeDefault(id: string) {
    if (settingDefault.current) return;
    settingDefault.current = true;
    setNotice(null);
    setProblem(null);
    const result = await attempt(locale, () => merchantPort().setDefaultPoint(session, id));
    settingDefault.current = false;
    if (result.status === "auth") return;
    if (result.status === "forbidden") return refused();
    if (result.status === "notFound") return gone();
    // The answer may be lost after the change: the list shows what the server has.
    if (result.status !== "ok") {
      setProblem(t("defaultFailed"));
      reload();
      return;
    }
    setNotice(t("defaultSaved"));
    reload();
    // The pressed button goes with the reload.
    focusTitle();
  }

  async function confirmRemove() {
    if (!removing) return;
    const { id } = removing;
    const result = await attempt(locale, () => merchantPort().deletePoint(session, id));
    if (result.status === "auth") return;
    if (result.status === "forbidden") return refused();
    if (result.status === "notFound") return gone();
    if (result.status !== "ok") {
      setNotice(null);
      setProblem(t("removeFailed"));
      return;
    }
    setProblem(null);
    setNotice(t("removed"));
    reload();
    focusTitle();
  }

  return (
    <div className="flex flex-col gap-4">
      {isAdmin ? (
        <Button
          id="pickup-point-add"
          className="self-start"
          onClick={() => {
            setNotice(null);
            setProblem(null);
            setEditing("new");
          }}
        >
          <Icon name="plus" />
          {t("add")}
        </Button>
      ) : null}
      <p role="status" className="text-sm font-medium text-success">
        {notice}
      </p>
      {problem ? <Alert tone="error">{problem}</Alert> : null}
      {isAdmin && editing ? (
        <AddressForm
          namespace="pickupPoints.form"
          limits={LIMITS}
          key={editing}
          initial={points.find((point) => point.id === editing) ?? null}
          onCancel={() => {
            setEditing(null);
            document.getElementById("pickup-point-add")?.focus();
          }}
          onSave={save}
        />
      ) : null}
      {points.length === 0 && !editing ? (
        <p className="text-muted">{t("empty")}</p>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2">
          {points.map((point) => (
            <li key={point.id} className="min-w-0">
              <Card className="flex h-full flex-col gap-2 break-words">
                <Icon name="pin" />
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <h2 className="min-w-0 text-h4">
                    <bdi>{point.label}</bdi>
                  </h2>
                  {point.isDefault ? <Badge tone="orange">{t("default")}</Badge> : null}
                </div>
                <p className="text-sm text-muted">
                  <bdi>{point.text}</bdi>
                </p>
                {point.landmark ? (
                  <p className="text-sm text-muted">
                    {t.rich("landmark", { landmark: () => <bdi>{point.landmark}</bdi> })}
                  </p>
                ) : null}
                {!usesApi("pricing") ? null : point.pin ? (
                  <p className="flex items-center gap-1.5 text-sm">
                    <Icon name="pin" size="sm" />
                    {t("pinned")}
                  </p>
                ) : (
                  <p className="text-sm text-muted">{t("notPinned")}</p>
                )}
                {isAdmin ? (
                  <div className="mt-auto flex flex-wrap gap-2 pt-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t("editLabel", { label: point.label })}
                      onClick={() => {
                        setNotice(null);
                        setProblem(null);
                        setEditing(point.id);
                      }}
                    >
                      <Icon name="edit" size="sm" />
                      {t("edit")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t("removeLabel", { label: point.label })}
                      onClick={() => setRemoving(point)}
                    >
                      {t("remove")}
                    </Button>
                    {/* Named by its text, then the point: WCAG 2.5.3 wants the visible words in one piece. */}
                    {point.isDefault ? null : (
                      <Button size="sm" variant="ghost" onClick={() => void makeDefault(point.id)}>
                        {t("setDefault")} <bdi className="sr-only">{point.label}</bdi>
                      </Button>
                    )}
                  </div>
                ) : null}
              </Card>
            </li>
          ))}
        </ul>
      )}

      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={t("removeDialog.title")}
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus>
              {t("removeDialog.keep")}
            </Button>
            <Button type="submit" variant="danger" onClick={confirmRemove}>
              {t("removeDialog.confirm")}
            </Button>
          </>
        }
      >
        <p>{t.rich("removeDialog.text", { label: () => <bdi>{removing?.label}</bdi> })}</p>
      </Dialog>
    </div>
  );
}
