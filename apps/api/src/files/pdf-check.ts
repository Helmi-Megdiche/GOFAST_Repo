import { constants, inflateSync } from "node:zlib";

/** `PROVISIONAL.pdfCheck`. */
export type PdfLimits = { streamBytes: number; totalBytes: number; streamCost: number };

/** White space and delimiters of PDF (ISO 32000-1, 7.2.2), for a character class. */
const SPACE = String.raw`\0\t\n\f\r `;
const END = String.raw`(?=[${SPACE}()<>\[\]{}/%]|$)`;
/** A name: any of its characters may be written `#xx`. */
const spelled = (name: string): string =>
  [...name]
    .map((c) => {
      const hex = c.charCodeAt(0).toString(16);
      return `(?:${c}|#${[...hex].map((d) => (/[a-f]/.test(d) ? `[${d}${d.toUpperCase()}]` : d)).join("")})`;
    })
    .join("");
/** What follows a key whose value is a text, a dictionary or a reference. */
const VALUE = String.raw`(?:[${SPACE}]*[(<%]|[${SPACE}]+\d)`;

const ACTION = new RegExp(`/(?:${spelled("JavaScript")}|${spelled("Launch")})${END}`, "g");
const SCRIPT = new RegExp(`/${spelled("JS")}${VALUE}`, "g");
const ENCRYPT = new RegExp(`/${spelled("Encrypt")}${VALUE}`);
/** Where the data of a stream starts. */
const STREAM = /(?<!end)stream[ \t]*(?:\r\n|\n|\r)/g;

const isSpace = (c: number) => c === 32 || (c >= 9 && c <= 13 && c !== 11) || c === 0;
const isRegular = (c: number) =>
  !isSpace(c) &&
  !(c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93) &&
  !(c === 123 || c === 125 || c === 47 || c === 37);

/** `HTML/JavaScript` is a word of a text. As the type of an action the name follows `/S`, a delimiter or a space. */
function followsText(text: string, at: number): boolean {
  let from = at;
  while (from > 0 && at - from < 4 && isRegular(text.charCodeAt(from - 1))) from -= 1;
  return from < at && !/^\/(?:S|#53)$/.test(text.slice(from - 1, at));
}

/** The bytes of an image may spell a name this short: it counts among readable characters only. */
const readable = (text: string, at: number) =>
  /^[\t\n\f\r -~]*$/.test(text.slice(Math.max(0, at - 8), at));

/**
 * Whether a script or launch action stands in `text`. `page`: the texts it shows, in parentheses (they nest; `\` escapes), are not looked
 * at.
 */
function hasAction(text: string, page = false): boolean {
  for (const [pattern, counts] of [
    [ACTION, (at: number) => !followsText(text, at)],
    [SCRIPT, (at: number) => readable(text, at)],
  ] as const) {
    let i = 0;
    let depth = 0;
    for (const { index } of text.matchAll(pattern)) {
      for (; page && i < index; i += 1) {
        const c = text.charCodeAt(i);
        if (c === 92) i += 1;
        else if (c === 40) depth += 1;
        else if (c === 41 && depth > 0) depth -= 1;
      }
      if (depth === 0 && counts(index)) return true;
    }
  }
  return false;
}

/** The end of the text in parentheses that starts at `at` (they nest; `\` escapes), at most `to`. */
function textEnd(text: string, at: number, to: number): number {
  let depth = 0;
  for (let i = at; i < to; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 92) i += 1;
    else if (c === 40) depth += 1;
    else if (c === 41 && --depth === 0) return i + 1;
  }
  return to;
}

type Dictionary = {
  /** Every name in it, decoded. */
  names: Set<string>;
  /** The names of `/Filter`; null when it is not written in place. */
  filters: string[] | null;
};

const HEADER_WINDOW = 16 * 1024;
const NAME = /[^\0\t\n\f\r ()<>[\]{}/%]*/y;

/** The dictionary that stands alone in `text`; null when that is not what stands there. */
function readDictionary(text: string): Dictionary | null {
  const names = new Set<string>();
  const tokens: string[] = [];
  let depth = 0;
  let closed = false;
  for (let i = 0; i < text.length;) {
    const c = text.charCodeAt(i);
    if (isSpace(c)) i += 1;
    else if (c === 37) while (i < text.length && !/[\r\n]/.test(text[i]!)) i += 1;
    else if (closed) return null;
    else if (text.startsWith("<<", i)) {
      depth += 1;
      i += 2;
      tokens.push("<<");
    } else if (depth === 0) return null;
    else if (text.startsWith(">>", i)) {
      depth -= 1;
      closed = depth === 0;
      i += 2;
      tokens.push(">>");
    } else if (c === 40) {
      i = textEnd(text, i, text.length);
      tokens.push("()");
    } else if (c === 60) {
      const end = text.indexOf(">", i);
      if (end < 0) return null;
      i = end + 1;
      tokens.push("()");
    } else if (c === 41 || c === 62) return null;
    else {
      NAME.lastIndex = i + 1;
      const end = isRegular(c) || c === 47 ? i + 1 + NAME.exec(text)![0].length : i + 1;
      let token = text.slice(i, end);
      if (c === 47) {
        token = token.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) =>
          String.fromCharCode(parseInt(hex, 16)),
        );
        names.add(token);
      }
      tokens.push(token);
      i = end;
    }
  }
  if (!closed) return null;
  const at = tokens.indexOf("/Filter");
  let filters: string[] | null = [];
  if (at >= 0) {
    // Written twice: which one counts is the reader's choice.
    if (tokens.indexOf("/Filter", at + 1) >= 0) return null;
    const list = tokens[at + 1] === "[";
    const end = list ? tokens.indexOf("]", at) : at + 2;
    filters = tokens.slice(at + (list ? 2 : 1), end);
    if (filters.some((f) => !f.startsWith("/"))) filters = null;
  }
  // A predictor changes the bytes after they are inflated.
  const predictor = tokens.indexOf("/Predictor");
  if (predictor >= 0 && tokens[predictor + 1] !== "1") names.add("(predictor)");
  const parms = Math.max(tokens.indexOf("/DecodeParms"), tokens.indexOf("/DP"));
  if (parms >= 0 && /^\d/.test(tokens[parms + 1] ?? "")) names.add("(predictor)");
  return { names, filters };
}

/** Where the dictionary of the stream whose word `stream` is at `at` starts: after its `n n obj`. Null when there is none near. */
function dictionaryStart(text: string, at: number): number | null {
  const from = Math.max(0, at - HEADER_WINDOW);
  const window = text.slice(from, at);
  for (let i = window.lastIndexOf("obj"), tries = 0; i > 0 && tries < 8; tries += 1) {
    const before = window.slice(Math.max(0, i - 64), i);
    const line = before.slice(Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r")) + 1);
    if (/\d[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+$/.test(before) && !line.includes("%"))
      return from + i + 3;
    i = window.lastIndexOf("obj", i - 1);
  }
  return null;
}

const FLATE = new Set(["/FlateDecode", "/Fl"]);

/**
 * SEC9 (FE-05), PROVISIONAL (cahier silent): whether a PDF is refused because it is encrypted, or carries a script or launch action
 * (`/JavaScript`, `/JS`, `/Launch`), in plain bytes or in a compressed stream; also when a compressed stream is damaged or larger than
 * `limits`, or a stream of objects cannot be read. An opening page, a form, an outline or a link is no reason.
 *
 * Not a PDF reader. Images and fonts are not inflated. In the other streams (pages, mostly) the texts shown are left out, so a page may say
 * "/JS"; a page that is not compressed, or a title, that holds the bare word "/JavaScript" or "/Launch" is refused, which is rare.
 * Synchronous: `limits` bounds the work.
 */
export function pdfRefused(bytes: Buffer, limits: PdfLimits): boolean {
  const text = bytes.toString("latin1");
  if (ENCRYPT.test(text) || hasAction(text)) return true;
  let left = limits.totalBytes;
  let read: number | null = null;
  for (const m of text.matchAll(STREAM)) {
    const start = m.index + m[0].length;
    const from = dictionaryStart(text, m.index);
    // An object has one stream: its dictionary is read once.
    const header = from === null || from === read ? null : text.slice(from, m.index);
    const dictionary = header === null ? null : readDictionary(header);
    // Reading a long dictionary costs more than inflating as many bytes.
    left -= Math.max(limits.streamCost, 16 * (header?.length ?? 0));
    read = from;
    if (left < 0) return true;
    const objects =
      dictionary !== null && (dictionary.names.has("/ObjStm") || dictionary.names.has("/First"));
    if (dictionary) {
      const { names, filters } = dictionary;
      if (objects) {
        if (filters?.length === 0) continue;
        if (filters?.length !== 1 || !FLATE.has(filters[0]!) || names.has("(predictor)"))
          return true;
      } else {
        const picture =
          names.has("/Image") ||
          names.has("/Length1") ||
          names.has("/Type1C") ||
          names.has("/CIDFontType0C") ||
          names.has("/OpenType");
        if (picture || !filters || !FLATE.has(filters[0] ?? "")) continue;
      }
    } else {
      // The word in a text, unless compressed data follows it.
      const a = bytes[start] ?? 0;
      const zlib = (a & 0x0f) === 8 && ((a << 8) | (bytes[start + 1] ?? 0)) % 31 === 0;
      if (!zlib) continue;
    }
    if (/^[\r\n]*endstream/.test(text.slice(start, start + 16))) continue;
    let out: string;
    try {
      // The data ends where the compressor says, whatever `/Length` does.
      const { buffer, engine } = inflateSync(bytes.subarray(start), {
        maxOutputLength: Math.min(limits.streamBytes, left + limits.streamCost),
        chunkSize: 64 * 1024,
        finishFlush: constants.Z_FINISH,
        info: true,
      }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
      left -= Math.max(
        0,
        buffer.length - limits.streamCost,
        engine.bytesWritten - limits.streamCost,
      );
      out = buffer.toString("latin1");
    } catch {
      return true;
    }
    if (hasAction(out, dictionary !== null && !objects)) return true;
  }
  return false;
}
