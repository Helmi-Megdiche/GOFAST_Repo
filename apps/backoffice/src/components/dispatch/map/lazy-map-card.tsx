"use client";

import {
  Component,
  Suspense,
  lazy,
  useState,
  type ComponentProps,
  type LazyExoticComponent,
  type ReactNode,
} from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, cn } from "@fastgo/ui";
import { Loading } from "../../orders/read-states";
import type { MapCard } from "./map-card";

/** The card of `MapCard` without its content: the title, then `children`. */
function Frame({ fill, busy, children }: { fill?: boolean; busy?: boolean; children: ReactNode }) {
  const t = useTranslations("backoffice.dispatch.map");
  return (
    <Card
      as="section"
      flush
      aria-busy={busy}
      aria-label={t("title")}
      className={cn("min-w-0", fill && "flex h-full min-h-0 flex-col")}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line px-4 py-3">
        <h2 className="text-h4">{t("title")}</h2>
      </div>
      {children}
    </Card>
  );
}

/** The card while the code of the map arrives: the title and the box of `MapCard` before its first read, so nothing moves. */
export function MapPlaceholder({ fill }: { fill?: boolean }) {
  const t = useTranslations("backoffice.dispatch.map");
  return (
    <Frame fill={fill} busy>
      <div
        className={cn(
          "flex items-center justify-center bg-map",
          fill ? "min-h-60 flex-1" : "h-[340px] sm:h-[420px]",
        )}
      >
        <Loading>{t("loading")}</Loading>
      </div>
    </Frame>
  );
}

/** The card's own error when its code does not arrive (BO-07: the map fails alone). */
function MapFailed({
  fill,
  again,
  onRetry,
}: {
  fill?: boolean;
  /** A retry has failed too: the file may be gone (a new release), and only a reload of the page gets the new one. */
  again: boolean;
  onRetry: () => void;
}) {
  const t = useTranslations("backoffice.dispatch.map");
  return (
    <Frame fill={fill}>
      <div className="flex flex-col items-start gap-3 p-4">
        <Alert tone="error">
          {t("error")}
          {again ? <span className="mt-1 block">{t("reload")}</span> : null}
        </Alert>
        <Button size="sm" variant="secondary" onClick={onRetry}>
          {t("retry")}
        </Button>
      </div>
    </Frame>
  );
}

class Boundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

// `lazy` keeps a failed import for good: each try needs its own.
let chunk: LazyExoticComponent<typeof MapCard> | null = null;
const loadChunk = () =>
  (chunk ??= lazy(() =>
    import("./map-card").then(
      (m) => ({ default: m.MapCard }),
      (error: unknown) => {
        chunk = null;
        throw error;
      },
    ),
  ));

/** The live map, its code apart from the screen's: the queue never waits for it, and goes on without it. */
export function LazyMapCard(props: ComponentProps<typeof MapCard>) {
  const [attempt, setAttempt] = useState(() => ({ Map: loadChunk(), n: 0 }));
  const retry = () => setAttempt(({ n }) => ({ Map: loadChunk(), n: n + 1 }));
  return (
    <Boundary
      key={attempt.n}
      fallback={<MapFailed fill={props.fill} again={attempt.n > 0} onRetry={retry} />}
    >
      <Suspense fallback={<MapPlaceholder fill={props.fill} />}>
        <attempt.Map {...props} />
      </Suspense>
    </Boundary>
  );
}
