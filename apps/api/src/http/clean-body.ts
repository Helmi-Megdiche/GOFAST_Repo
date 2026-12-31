import { cleanFreeText } from "@fastgo/domain";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Where a text stands in a body: property names, `*` for every entry of a list. */
export type TextPath = readonly string[];
export type BodyTexts = {
  /** What a person types: cleaned before it is checked. */
  free: TextPath[];
  /** Texts the contract gives no format for, compared or decoded as sent (codes, tokens, ids, a file): never touched. */
  asSent: TextPath[];
};

/** A pattern that only asks for something visible says nothing of the content: the text is still typed freely. */
const ANY_TEXT = new Set(["\\S", "^[^\\S\\r\\n]*\\S[^\\r\\n]*$"]);

/** By property name, in every body. */
const AS_SENT = new Set([
  "identifier", // a phone number or an e-mail address
  "credential",
  "altcha",
  "upload_token",
  "token",
  "code",
  "promo_code",
  "tracking_code",
  "api_key",
  "category", // one of a list the server holds
]);
/** By operation: a name that is free text elsewhere. */
const AS_SENT_IN: Record<string, readonly string[]> = {
  importBankStatement: ["content"], // the file itself
  createMissionEvent: ["parcels.*"], // the barcodes scanned
};

/** Every text of a body that the contract leaves open (no enum, format or pattern of its own), read from the schema once. */
export function bodyTexts(
  operationId: string,
  schema: Json | undefined,
  deref: (s: Json) => Json,
): BodyTexts {
  const found = new Map<string, TextPath>();
  const visit = (raw: Json, path: TextPath): void => {
    const s = deref(raw);
    for (const part of [...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])])
      visit(part as Json, path);
    for (const [name, property] of Object.entries<Json>(s.properties ?? {}))
      visit(property, [...path, name]);
    if (s.items) visit(s.items as Json, [...path, "*"]);
    if (s.additionalProperties && typeof s.additionalProperties === "object")
      visit(s.additionalProperties as Json, [...path, "*"]);
    if (![s.type].flat().includes("string")) return;
    if (s.enum || s.const !== undefined || s.format) return;
    if (s.pattern !== undefined && !ANY_TEXT.has(s.pattern as string)) return;
    found.set(path.join("."), path);
  };
  if (schema) visit(schema, []);
  const out: BodyTexts = { free: [], asSent: [] };
  for (const [key, path] of found) {
    const asSent = AS_SENT.has(path.at(-1)!) || AS_SENT_IN[operationId]?.includes(key);
    (asSent ? out.asSent : out.free).push(path);
  }
  return out;
}

function cleanAt(node: unknown, path: TextPath, depth: number): void {
  if (node === null || typeof node !== "object") return;
  const holder = node as Record<string, unknown>;
  const step = path[depth]!;
  for (const key of step === "*"
    ? Object.keys(holder)
    : Object.hasOwn(holder, step)
      ? [step]
      : []) {
    const value = holder[key];
    if (depth < path.length - 1) cleanAt(value, path, depth + 1);
    else if (typeof value === "string") holder[key] = cleanFreeText(value);
  }
}

/** SEC8: cleans the typed texts of a body in place, whatever its shape (the validator runs after). */
export function cleanBody(body: unknown, texts: BodyTexts): void {
  for (const path of texts.free) cleanAt(body, path, 0);
}
