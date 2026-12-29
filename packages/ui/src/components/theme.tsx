"use client";

import { useLayoutEffect, useSyncExternalStore } from "react";
import { cn } from "../lib/cn";
import {
  chooseTheme,
  deviceMode,
  subscribeTheme,
  THEME_CHOICES,
  themeChoice,
  themeMode,
  watchTheme,
  type ThemeChoice,
  type ThemeMode,
} from "../lib/theme";
import { Chip } from "./chip";
import { Icon } from "./icon";

/** What was chosen, and the mode it gives now. "auto" and light on the server, right after the page is live. */
export function useTheme(): { choice: ThemeChoice; mode: ThemeMode } {
  const choice = useSyncExternalStore(subscribeTheme, themeChoice, () => "auto" as const);
  const mode = useSyncExternalStore(subscribeTheme, themeMode, () => "light" as const);
  return { choice, mode };
}

/**
 * Once per app, inside `<html>`: keeps the page on the mode of the device or of the person. It also writes the mode again when React
 * makes a new `<html>` (a change of language), which drops what the first script wrote.
 */
export function ThemeSync(): null {
  useLayoutEffect(() => watchTheme(), []);
  return null;
}

/**
 * The moon or sun of the headers (mockup .thb), on navy. Going back to the mode of the device gives "auto" back: a visitor with no
 * profile page has no other way to it.
 */
export function ThemeButton({
  toDarkLabel,
  toLightLabel,
  compact,
  onLight,
}: {
  toDarkLabel: string;
  toLightLabel: string;
  /** 36 px for a header with a mouse; 44 px everywhere else. */
  compact?: boolean;
  /** On a surface that follows the mode, not on navy. */
  onLight?: boolean;
}) {
  const { mode } = useTheme();
  const dark = mode === "dark";
  return (
    <button
      type="button"
      data-theme-button
      aria-label={dark ? toLightLabel : toDarkLabel}
      onClick={() => {
        const next = dark ? "light" : "dark";
        chooseTheme(next === deviceMode() ? "auto" : next);
      }}
      className={cn(
        "inline-flex flex-none cursor-pointer items-center justify-center rounded-full border-0 bg-transparent",
        onLight ? "text-ink hover:bg-fill" : "text-on-inverse hover:bg-white/10",
        compact ? "size-9" : "size-11",
      )}
    >
      <Icon name={dark ? "sun" : "moon"} />
    </button>
  );
}

/** The setting itself (mockup C09): Automatique, Clair, Sombre. */
export function ThemeChips({
  label,
  labels,
}: {
  label: string;
  labels: Record<ThemeChoice, string>;
}) {
  const { choice } = useTheme();
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {THEME_CHOICES.map((value) => (
        <Chip key={value} aria-pressed={choice === value} onClick={() => chooseTheme(value)}>
          {labels[value]}
        </Chip>
      ))}
    </div>
  );
}
