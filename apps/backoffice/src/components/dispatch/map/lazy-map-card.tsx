"use client";

import dynamic from "next/dynamic";
import type { ComponentProps } from "react";
import { useTranslations } from "next-intl";
import { Card, cn } from "@fastgo/ui";
import { Loading } from "../../orders/read-states";
import type { MapCard } from "./map-card";

/** The card while the code of the map arrives: the title and the box of `MapCard` before its first read, so nothing moves. */
export function MapPlaceholder({ fill }: { fill?: boolean }) {
  const t = useTranslations("backoffice.dispatch.map");
  return (
    <Card
      as="section"
      flush
      aria-busy="true"
      className={cn("min-w-0", fill && "flex h-full min-h-0 flex-col")}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line px-4 py-3">
        <h2 className="text-h4">{t("title")}</h2>
      </div>
      <div
        className={cn(
          "flex items-center justify-center bg-map",
          fill ? "min-h-60 flex-1" : "h-[340px] sm:h-[420px]",
        )}
      >
        <Loading>{t("loading")}</Loading>
      </div>
    </Card>
  );
}

const Loaded = dynamic(() => import("./map-card").then((m) => m.MapCard), {
  ssr: false,
  loading: () => <MapPlaceholder />,
});
const LoadedFill = dynamic(() => import("./map-card").then((m) => m.MapCard), {
  ssr: false,
  loading: () => <MapPlaceholder fill />,
});

/** The live map, its code apart from the screen's: the queue never waits for it. */
export function LazyMapCard(props: ComponentProps<typeof MapCard>) {
  const Map = props.fill ? LoadedFill : Loaded;
  return <Map {...props} />;
}
