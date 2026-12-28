import { cn } from "../lib/cn";

/**
 * The logo files are served by the app from /brand (apps/web/public/brand).
 * 657 x 135. The wordmark is provisional, drawn by us until the company sends its own file; the box is the one of
 * the first logo. Never mirrored in RTL.
 */
export type LogoVariant = "on-dark" | "on-light";

const FILES: Record<LogoVariant, string> = {
  "on-dark": "logo-dark.svg",
  "on-light": "logo-light.svg",
};

export function Logo({
  variant = "on-light",
  basePath = "/brand",
  alt = "Apex Express Delivery",
  className,
}: {
  /**
   * on-dark: for navy backgrounds (header, footer), the white logo in both modes.
   * on-light: for the page and cards. They turn dark in dark mode (ESP-07), so both files are
   * there and the tokens show the one that reads; paper (data-theme="light", print) keeps navy.
   */
  variant?: LogoVariant;
  basePath?: string;
  alt?: string;
  className?: string;
}) {
  // Plain <img>: packages/ui does not depend on next/image. The hidden one is not in the
  // accessibility tree, and lazy keeps the browser from loading it.
  const image = (file: LogoVariant, extra?: { className: string; loading: "lazy" }) => (
    <img
      src={`${basePath}/${FILES[file]}`}
      width={657}
      height={135}
      alt={alt}
      loading={extra?.loading}
      className={cn(extra?.className ?? "block", "h-9 w-auto", className)}
    />
  );
  if (variant === "on-dark") return image("on-dark");
  return (
    <>
      {image("on-light", { className: "[display:var(--fg-logo-navy)]", loading: "lazy" })}
      {image("on-dark", { className: "[display:var(--fg-logo-white)]", loading: "lazy" })}
    </>
  );
}
