"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Dialog, Icon, PageHeader } from "@fastgo/ui";
import { usePathname, useRouter } from "@/i18n/navigation";
import {
  canReadZones,
  canWriteZones,
  createBody,
  createZone,
  crossingSides,
  emptyForm,
  fetchZonesMap,
  formOf,
  parseCapacity,
  samePoints,
  updateBody,
  updateZone,
  zoneName,
  MAX_DEGREES,
  type LngLat,
  type Locale,
  type NameField,
  type ZoneForm,
  type ZoneOnMap,
  type ZoneRefusal,
  type ZoneSaved,
  type ZoneStep,
} from "@/lib/zones";
import type { ApiClient } from "@/lib/api";
import { useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { useStepWith, useUnsureText } from "../use-step";
import { DrawPanel } from "./draw-panel";
import { useLeaveGuard } from "./use-leave-guard";
import type { TakenNames } from "./zone-fields";
import { ZoneList } from "./zone-list";
import { ZoneMapView, type Corner } from "./zone-map";
import { EditPanel, ZonePanel } from "./zone-panel";

type Drawing = { zone: ZoneOnMap | null; form: ZoneForm; corners: Corner[] };
type Notice = { kind: "created" | "saved" | "switchedOff" | "switchedOn"; overlaps: string[] };

// An ended session (a 401, or the live socket) unmounts the screen: the drawing waits here for the same person to come back to it.
let kept: { account: string; drawing: Drawing } | null = null;
let corners = 0;
const corner = (point: LngLat): Corner => ({ lng: point.lng, lat: point.lat, id: ++corners });

/** A17 (BO-13, R201, DR18): the delivery zones. Opérations, Logistique and Admin draw and change them; Direction reads. */
export function ZonesScreen() {
  const role = useRole();
  return role && canReadZones(role) ? <Zones canWrite={canWriteZones(role)} /> : <ForbiddenPage />;
}

function Zones({ canWrite }: { canWrite: boolean }) {
  const t = useTranslations("backoffice.zones");
  const locale = useLocale() as Locale;
  const { state, sessionLost, signOut } = useSession();
  const account = state.phase === "ready" && state.me ? state.me.account_id : "";
  const router = useRouter();
  const pathname = usePathname();
  const selectedId = useSearchParams().get("zone");
  const { answer, refresh, reload } = useRead(fetchZonesMap, "zones");
  const unsure = useUnsureText();
  const step = useStepWith<ZoneSaved, ZoneRefusal>((refusal) =>
    refusal === "unavailable" ? unsure : t(`errors.${refusal}`, { max: MAX_DEGREES }),
  );

  const [drawing, setDrawing] = useState<Drawing | null>(() =>
    kept?.account === account ? kept.drawing : null,
  );
  const drawingRef = useRef(drawing);
  useEffect(() => {
    drawingRef.current = drawing;
  });
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    kept = null;
    return () => {
      mounted.current = false;
      if (sessionLost() && drawingRef.current) kept = { account, drawing: drawingRef.current };
    };
  }, [account, sessionLost]);
  // The names form that is open, and whether it has changes. It lasts only while its zone is the one selected.
  const [edit, setEdit] = useState<{ id: string; dirty: boolean } | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [refusal, setRefusal] = useState<ZoneRefusal | null>(null);
  const [taken, setTaken] = useState<TakenNames | null>(null);
  // What the person asked to do while there is unsaved work: done once they agree to lose it.
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  // Bumped when a form closes with nothing to announce: the focus goes to the panel, or to the list.
  const [home, setHome] = useState(0);
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);
  useEffect(() => {
    if (!home) return;
    (
      document.querySelector<HTMLElement>('[data-focus-home="panel"]') ??
      document.querySelector<HTMLElement>('[data-focus-home="list"]')
    )?.focus();
  }, [home]);
  // What was just saved, shown until the next read arrives.
  const [saved, setSaved] = useState<{ zone: ZoneOnMap; base: unknown } | null>(null);
  const sending = useRef(false);
  const centerRef = useRef<(() => LngLat) | null>(null);
  const reveal = useRef(false);

  const read = answer?.status === "ok" ? answer.zones : null;
  const zones =
    read && saved && saved.base === answer
      ? [...read.filter((z) => z.id !== saved.zone.id), saved.zone].sort((a, b) =>
          a.name.localeCompare(b.name, "fr"),
        )
      : read;
  const selected = zones?.find((z) => z.id === selectedId) ?? null;
  // The selection changed by a link, Back or the address: the form is gone for good, with what it was told.
  if (edit && edit.id !== selected?.id) {
    setEdit(null);
    setRefusal(null);
    setTaken(null);
    step.setError(null);
  }
  const editing = edit?.id ?? null;

  const select = (id: string | null) => {
    setEdit(null);
    setRefusal(null);
    setTaken(null);
    step.setError(null);
    router.replace(id ? `${pathname}?zone=${id}` : pathname, { scroll: false });
  };
  // On a phone the list is under the map: a zone picked there shows its panel.
  useEffect(() => {
    if (!reveal.current || !selected) return;
    reveal.current = false;
    if (window.matchMedia("(max-width: 1023px)").matches)
      document.getElementById("zones-main")?.scrollIntoView({ block: "start" });
  }, [selected]);

  const start = (zone: ZoneOnMap | null) => {
    setNotice(null);
    setRefusal(null);
    setTaken(null);
    step.setError(null);
    setEdit(null);
    setDrawing({
      zone,
      form: zone ? formOf(zone) : emptyForm(),
      corners: (zone?.points ?? []).map(corner),
    });
  };
  /** A save had no answer: the zone may be saved, so the list is read again until the form is closed. */
  const lost = useRef(false);
  const readLost = () => {
    if (lost.current) refresh();
    lost.current = false;
  };
  const stop = () => {
    readLost();
    setLeaving(null);
    setDrawing(null);
    setRefusal(null);
    setTaken(null);
    step.setError(null);
  };
  const hasWork = (d: Drawing) =>
    d.zone
      ? d.zone.points
        ? !samePoints(d.corners, d.zone.points)
        : d.corners.length > 0
      : d.corners.length > 0 ||
        Boolean(d.form.name || d.form.name_ar || d.form.name_en || d.form.capacity);
  const closeEdit = () => {
    readLost();
    setLeaving(null);
    setEdit(null);
    setRefusal(null);
    setTaken(null);
    step.setError(null);
  };
  const unsaved = drawing ? hasWork(drawing) : Boolean(edit?.dirty);
  /** Does `action`, after a question when it would lose work. */
  const ask = (action: () => void) => {
    if (unsaved) setLeaving(() => action);
    else action();
  };
  useLeaveGuard(
    unsaved,
    (go, signingOut) =>
      setLeaving(() => () => {
        // A sign-out the server refuses keeps the person here, with their work.
        if (!signingOut) {
          stop();
          closeEdit();
        }
        go();
      }),
    () =>
      void signOut().then((done) => {
        if (done) router.replace("/connexion");
      }),
  );
  const cancel = () => {
    if (!drawing || step.busy) return;
    ask(() => {
      stop();
      setHome((n) => n + 1);
    });
  };
  const pick = (id: string) => {
    // The zone already being edited: nothing to do, and nothing to lose.
    if (id === editing) return;
    ask(() => {
      setNotice(null);
      select(id);
    });
  };
  const escape = useRef(cancel);
  useEffect(() => {
    escape.current = cancel;
  });
  const active = drawing !== null;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || (e.target as Element).closest?.("dialog")) return;
      e.preventDefault();
      escape.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active]);

  /** One write at a time. True when it was saved. */
  async function save(
    kind: Notice["kind"],
    send: (client: ApiClient) => Promise<ZoneStep>,
  ): Promise<boolean> {
    if (sending.current) return false;
    sending.current = true;
    setNotice(null);
    setRefusal(null);
    setTaken(null);
    let refused = false;
    const result = await step.run("zone", send, (why) => {
      refused = true;
      setRefusal(why);
    });
    sending.current = false;
    if (!result) {
      if (!refused) lost.current = true;
      // Also after a refusal that follows: the first read may have failed with the same connection.
      if (lost.current) refresh();
      return false;
    }
    // Saved while the session ended under it: that drawing must not come back.
    if (kept && kept.drawing === drawing) kept = null;
    lost.current = false; // read again below
    if (!mounted.current) return false;
    setSaved({ zone: result.zone, base: answer });
    setNotice({ kind, overlaps: result.overlaps.map((o) => zoneName(o, locale)) });
    stop();
    select(result.zone.id);
    refresh();
    return true;
  }

  const saveDrawing = () => {
    if (!drawing) return;
    const points = drawing.corners.map(({ lng, lat }) => ({ lng, lat }));
    const { zone, form } = drawing;
    if (!zone)
      void save("created", (client) =>
        createZone(client, createBody(form, points), (fields) => refused(fields, form)),
      );
    else if (samePoints(points, zone.points)) {
      stop();
      setHome((n) => n + 1);
    } else void save("saved", (client) => updateZone(client, zone.id, { points }));
  };
  const refused = (fields: NameField[], form: ZoneForm) => setTaken({ fields, form });

  /** A change of the corners also drops what the server said of the outline. */
  const reshape = (change: (corners: Corner[]) => Corner[]) => {
    // Nothing moves while a write is on its way: it would be lost.
    if (sending.current) return;
    setRefusal((r) => (r === "badOutline" ? null : r));
    if (refusal === "badOutline") step.setError(null);
    setDrawing((d) => d && { ...d, corners: change(d.corners) });
  };
  const add = (point: LngLat) =>
    reshape((list) => (list.length >= 200 ? list : [...list, corner(point)]));
  const moveCorner = (id: number, point: LngLat) =>
    reshape((list) => list.map((c) => (c.id === id ? { ...point, id } : c)));
  const remove = (id: number) => reshape((list) => list.filter((c) => c.id !== id));

  if (answer?.status === "forbidden") return <ForbiddenPage />;

  const outlineError =
    refusal === "badOutline" ? t("errors.badOutline", { max: MAX_DEGREES }) : undefined;
  const formError = refusal === "nameTaken" || outlineError ? null : step.error;

  return (
    <>
      <PageHeader
        title={t("title")}
        actions={
          canWrite && zones && !drawing ? (
            <Button onClick={() => ask(() => start(null))} disabled={step.busy}>
              <Icon name="plus" size="sm" />
              {t("draw")}
            </Button>
          ) : undefined
        }
      />
      {notice ? (
        <div ref={noticeRef} tabIndex={-1} className="flex flex-col gap-2">
          <Alert tone="success">{t(`done.${notice.kind}`)}</Alert>
          {notice.overlaps.length ? (
            <Alert tone="warning">
              {t("done.overlaps", {
                names: new Intl.ListFormat(locale, { type: "conjunction" }).format(notice.overlaps),
              })}
            </Alert>
          ) : null}
        </div>
      ) : null}
      {answer === null && !zones ? (
        <Loading>{t("loading")}</Loading>
      ) : !zones ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
          <div className="order-2 min-w-0 lg:order-1">
            {drawing ? (
              <DrawPanel
                zone={drawing.zone}
                form={drawing.form}
                onForm={(form) => setDrawing((d) => d && { ...d, form })}
                corners={drawing.corners}
                onAdd={add}
                onMove={moveCorner}
                onRemove={remove}
                onRemoveLast={() => reshape((list) => list.slice(0, -1))}
                onRestart={() => reshape(() => [])}
                centerRef={centerRef}
                busy={step.busy}
                error={formError}
                taken={taken}
                outlineError={outlineError}
                onSave={saveDrawing}
                onCancel={cancel}
              />
            ) : (
              <ZoneList
                zones={zones}
                selected={selectedId}
                onPick={(id) => {
                  reveal.current = true;
                  pick(id);
                }}
              />
            )}
          </div>
          <div
            id="zones-main"
            className="order-1 flex min-w-0 scroll-mt-4 flex-col gap-4 lg:order-2"
          >
            <ZoneMapView
              zones={zones}
              selected={selectedId}
              onSelect={pick}
              centerRef={centerRef}
              drawing={
                drawing
                  ? {
                      corners: drawing.corners,
                      zoneId: drawing.zone?.id ?? null,
                      guide: drawing.zone !== null && !drawing.zone.points,
                      crossing: crossingSides(drawing.corners),
                      onAdd: add,
                      onMove: moveCorner,
                      onRemove: remove,
                      locked: step.busy,
                    }
                  : null
              }
            />
            {drawing || !selected ? null : editing === selected.id ? (
              <EditPanel
                key={selected.id}
                initial={formOf(selected)}
                busy={step.busy}
                error={formError}
                taken={taken}
                onDirty={(form) => {
                  const body = updateBody(selected, { ...form, active: selected.active });
                  // A capacity that is not one is not in the body, and is still typed work.
                  const dirty =
                    Object.keys(body).length > 0 || parseCapacity(form.capacity) === undefined;
                  setEdit({ id: selected.id, dirty });
                }}
                onCancel={() => {
                  closeEdit();
                  setHome((n) => n + 1);
                }}
                onSave={(form) => {
                  const body = updateBody(selected, { ...form, active: selected.active });
                  if (Object.keys(body).length === 0) {
                    closeEdit();
                    setHome((n) => n + 1);
                  } else
                    void save("saved", (client) =>
                      updateZone(client, selected.id, body, (fields) => refused(fields, form)),
                    );
                }}
              />
            ) : (
              <ZonePanel
                key={selected.id}
                zone={selected}
                canWrite={canWrite}
                busy={step.busy}
                error={step.error}
                onEdit={() => {
                  setNotice(null);
                  step.setError(null);
                  setEdit({ id: selected.id, dirty: false });
                }}
                onShape={() => start(selected)}
                onActive={(value) =>
                  save(value ? "switchedOn" : "switchedOff", (client) =>
                    updateZone(client, selected.id, { active: value }),
                  )
                }
                onClose={() => select(null)}
              />
            )}
          </div>
        </div>
      )}
      <Dialog
        open={leaving !== null}
        onClose={() => setLeaving(null)}
        title={t(drawing ? "leave.title" : "leave.editTitle")}
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus>
              {t(drawing ? "leave.stay" : "leave.editStay")}
            </Button>
            <Button
              onClick={() => {
                setLeaving(null);
                leaving?.();
              }}
            >
              {t("leave.confirm")}
            </Button>
          </>
        }
      >
        <p>{t("leave.text")}</p>
      </Dialog>
    </>
  );
}
