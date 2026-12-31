import { cleanFreeText } from "@fastgo/domain";
import type { AttachmentType } from "./sniff.ts";

/** The extensions each type answers to; the first is the one added. */
const EXTENSIONS: Record<AttachmentType, [string, ...string[]]> = {
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/webp": ["webp"],
  "application/pdf": ["pdf"],
};
/** The CHECK of core.files.file_name (0110), in code points. */
const MAX_CHARS = 100;

/**
 * GH-413: the name a claim attachment is stored and given back under. The sender's name is data only: no path, no control, format (bidi
 * overrides) or lone surrogate character, no leading dot, and an extension that says what the bytes are.
 */
export function cleanFileName(name: string | undefined, type: AttachmentType): string {
  const shown = (name ?? "")
    .split(/[/\\]/)
    .pop()!
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "");
  // SEC8: the rule of a typed text, once nothing more is removed between two marks.
  const base = cleanFreeText(shown)
    .trim()
    .replace(/^[.\s]+/, "");
  const allowed = EXTENSIONS[type];
  if (!base) return `document.${allowed[0]}`;
  const dot = base.lastIndexOf(".");
  const agrees = dot > 0 && allowed.includes(base.slice(dot + 1).toLowerCase());
  const ext = agrees ? base.slice(dot) : `.${allowed[0]}`;
  const stem = agrees ? base.slice(0, dot) : base;
  return [...stem].slice(0, MAX_CHARS - ext.length).join("") + ext;
}
