import { nativeApiOrigin } from "@fastgo/native/origin";

/**
 * The origin of this build (`VITE_FG_API_ORIGIN`), or null: every call of the native app then fails as `unavailable` and nothing is
 * sent. The browser build ignores it: same origin.
 */
export function buildApiOrigin(): string | null {
  return nativeApiOrigin(
    import.meta.env.VITE_FG_API_ORIGIN,
    import.meta.env.DEV || import.meta.env.VITE_FG_DEV === "1",
  );
}
