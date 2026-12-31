import { setImmediate as nextTurn } from "node:timers/promises";
import { constants, inflate } from "node:zlib";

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
/** What follows a key whose value is a text, a dictionary or a reference; a long blank counts as one, so that a match has a length. */
const VALUE = String.raw`(?:[${SPACE}]{0,1000}[(<%]|[${SPACE}]{1,1000}\d|[${SPACE}]{1000})`;

const ACTION = new RegExp(`/(?:${spelled("JavaScript")}|${spelled("Launch")})${END}`, "g");
const SCRIPT = new RegExp(`/${spelled("JS")}${VALUE}`, "g");
const ENCRYPT = new RegExp(`/${spelled("Encrypt")}${VALUE}`, "g");
/** The script element of a form template (XFA, which is XML), with or without a prefix, in one or two bytes a letter. */
const ELEMENT = /[<:]\0?s\0?c\0?r\0?i\0?p\0?t\0?[\t\n\r />]/g;
/** Where the data of a stream starts. */
const STREAM = /(?<!end)stream(?=[ \t\r\n])/g;
const DATA = /[ \t]*(?:\r\n|\n|\r)/y;

/** The loop of the API is held this long at most between two looks at the clock, about. */
const HOLD_MS = 5;
/** A long text is read in slices, the clock looked at after each. */
const SLICE = 64 * 1024;
/** More than any pattern matches. */
const OVERLAP = 1_200;

type Rest = () => Promise<void>;
/** Gives the loop back when it has been held long enough. */
function resting(): Rest {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < HOLD_MS) return;
    await nextTurn();
    since = performance.now();
  };
}

/** Where `pattern` matches in the slice of `text` that starts at `from`. */
function* matches(text: string, pattern: RegExp, from: number): Generator<number> {
  // Three characters before, for what must not stand there.
  const start = Math.max(0, from - 3);
  for (const { index } of text.slice(start, from + SLICE + OVERLAP).matchAll(pattern)) {
    const at = start + index;
    if (at >= from + SLICE) return;
    if (at >= from) yield at;
  }
}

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

/** `<script`, or `:script` when what stands before it is `<` and a prefix. */
function isElement(text: string, at: number): boolean {
  let i = at;
  while (i > 0 && at - i < SLICE && text[i] !== "<") {
    const c = text.charCodeAt(i);
    if (c !== 0 && !isRegular(c)) return false;
    i -= 1;
  }
  return text[i] === "<";
}

/** Whether `pattern` matches in `text` where `counts` says yes. */
async function has(
  text: string,
  pattern: RegExp,
  rest: Rest,
  counts: (at: number) => boolean = () => true,
): Promise<boolean> {
  for (let from = 0; from < text.length; from += SLICE) {
    for (const at of matches(text, pattern, from)) if (counts(at)) return true;
    await rest();
  }
  return false;
}

/** Says, for places asked in order, whether they stand outside the texts in parentheses (they nest; `\` escapes). */
function outsideTexts(text: string) {
  let i = 0;
  let depth = 0;
  return (at: number): boolean => {
    for (; i < at; i += 1) {
      const c = text.charCodeAt(i);
      if (c === 92) i += 1;
      else if (c === 40) depth += 1;
      else if (c === 41 && depth > 0) depth -= 1;
    }
    return depth === 0;
  };
}

/** Whether a script or launch action stands in `text`. `page`: the texts it shows, in parentheses, are not looked at. */
async function hasAction(text: string, rest: Rest, page = false): Promise<boolean> {
  for (const [pattern, counts] of [
    [ACTION, (at: number) => !followsText(text, at)],
    [SCRIPT, (at: number) => readable(text, at)],
  ] as const) {
    if (!page) {
      if (await has(text, pattern, rest, counts)) return true;
      continue;
    }
    const outside = outsideTexts(text);
    // Read up to the first match only when there is one, slice by slice.
    let read = 0;
    for (let from = 0; from < text.length; from += SLICE) {
      for (const at of matches(text, pattern, from)) {
        for (; read < from; read += SLICE) {
          outside(read);
          await rest();
        }
        if (outside(at) && counts(at)) return true;
      }
      await rest();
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
 * A form template (XFA) with a script element is refused too. A stream of another kind than objects under a filter other than Flate is not
 * read.
 *
 * `limits` bounds the work and the memory. The check gives the loop back between streams and between slices of a long text. One file at a
 * time: files sent together share neither the loop nor the memory at once, the next one waits.
 */
export function pdfRefused(bytes: Buffer, limits: PdfLimits): Promise<boolean> {
  const answer = queue.then(() => check(bytes, limits));
  queue = answer.catch(() => undefined);
  return answer;
}

let queue: Promise<unknown> = Promise.resolve();

/** The data ends where the compressor says, whatever `/Length` does. Null when it is damaged or longer than `max`. */
const inflated = (data: Buffer, max: number) =>
  new Promise<{ buffer: Buffer; bytesRead: number } | null>((resolve) => {
    inflate(
      data,
      {
        maxOutputLength: max,
        chunkSize: 64 * 1024,
        finishFlush: constants.Z_FINISH,
        info: true,
      },
      (error, result) => {
        if (error) return resolve(null);
        const { buffer, engine } = result as unknown as {
          buffer: Buffer;
          engine: { bytesWritten: number };
        };
        resolve({ buffer, bytesRead: engine.bytesWritten });
      },
    );
  });

async function check(bytes: Buffer, limits: PdfLimits): Promise<boolean> {
  const rest = resting();
  const text = bytes.toString("latin1");
  if (
    (await has(text, ENCRYPT, rest)) ||
    (await hasAction(text, rest)) ||
    (await has(text, ELEMENT, rest, (at) => isElement(text, at)))
  )
    return true;
  let left = limits.totalBytes;
  let read: number | null = null;
  for await (const word of streamWords(text, rest)) {
    DATA.lastIndex = word + "stream".length;
    if (!DATA.test(text)) continue;
    const start = DATA.lastIndex;
    const from = dictionaryStart(text, word);
    // An object has one stream: its dictionary is read once.
    const header = from === null || from === read ? null : text.slice(from, word);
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
    const result = await inflated(
      bytes.subarray(start),
      Math.min(limits.streamBytes, left + limits.streamCost),
    );
    if (!result) return true;
    const { buffer, bytesRead } = result;
    left -= Math.max(0, buffer.length - limits.streamCost, bytesRead - limits.streamCost);
    await rest();
    const out = buffer.toString("latin1");
    if (await hasAction(out, rest, dictionary !== null && !objects)) return true;
    if (!objects && (await has(out, ELEMENT, rest, (at) => isElement(out, at)))) return true;
  }
  return false;
}

async function* streamWords(text: string, rest: Rest): AsyncGenerator<number> {
  for (let from = 0; from < text.length; from += SLICE) {
    for (const at of matches(text, STREAM, from)) {
      yield at;
      await rest();
    }
    await rest();
  }
}
