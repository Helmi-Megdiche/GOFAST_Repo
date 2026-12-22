"use client";

import { Button, Icon } from "@fastgo/ui";

/** A button over one of our maps (zoom in, zoom out, see everything): 44 px. */
export function MapControl({
  icon,
  label,
  onClick,
}: {
  icon: "plus" | "minus" | "fit";
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      className="size-11 px-0"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Icon name={icon} />
    </Button>
  );
}

/** The outlines of the délégations come from OpenStreetMap (ODbL). */
export function OsmCredit() {
  return (
    <a
      href="https://www.openstreetmap.org/copyright"
      target="_blank"
      rel="noreferrer"
      className="absolute end-0 bottom-0 z-30 rounded-ss-sm bg-surface px-2 py-1 text-2xs text-muted underline"
    >
      © OpenStreetMap contributors
    </a>
  );
}
