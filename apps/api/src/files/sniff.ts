import type { ATTACHMENT_TYPES } from "@fastgo/domain";

export type AttachmentType = (typeof ATTACHMENT_TYPES)[number];

const starts = (bytes: Uint8Array, sig: number[], at = 0): boolean =>
  bytes.length >= at + sig.length && sig.every((b, i) => bytes[at + i] === b);
const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));

/** Signatures of the accepted types (the domain list, ATTACHMENT_TYPES). */
const SIGNATURES: [AttachmentType, (b: Uint8Array) => boolean][] = [
  ["image/jpeg", (b) => starts(b, [0xff, 0xd8, 0xff])],
  ["image/png", (b) => starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ["image/webp", (b) => starts(b, ascii("RIFF")) && starts(b, ascii("WEBP"), 8)],
  ["application/pdf", (b) => starts(b, ascii("%PDF-"))],
];

/**
 * GH-27 (supervisor 7675323764, plan v2 point 4): the type of an uploaded file, read from its first bytes. The file name and the type
 * the client declares are never read. Null for anything that is not one of the domain's ATTACHMENT_TYPES.
 */
export function sniffType(bytes: Uint8Array): AttachmentType | null {
  for (const [type, test] of SIGNATURES) if (test(bytes)) return type;
  return null;
}

/** Every type the sniffer can answer is in the domain list, and the reverse (checked by sniff.test.ts). */
export const SNIFFED_TYPES: readonly AttachmentType[] = SIGNATURES.map(([t]) => t);
