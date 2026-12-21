import { SheetError } from "./sheet.ts";

export type XmlHandlers = {
  open?: (name: string, attrs: Record<string, string>) => void;
  text?: (text: string) => void;
  close?: (name: string) => void;
};

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string) =>
  s.includes("&")
    ? s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/g, (all, e: string) => {
        if (e[0] !== "#") return NAMED[e]!;
        const code = e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
        // half of a surrogate pair is no character (the database could not hold it)
        const real = code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
        return real ? String.fromCodePoint(code) : all;
      })
    : s;

/** The name without its namespace prefix (`x:row` is `row`). */
const local = (name: string) => name.slice(name.indexOf(":") + 1);

/**
 * The little XML that the parts of a workbook need, read in one pass: elements, attributes, text and CDATA. No DTD, no
 * external entity. A document that does not close what it opens (a truncated entry) is `unreadable`.
 */
export function readXml(xml: string, on: XmlHandlers): void {
  const broken = () => new SheetError("unreadable");
  let depth = 0;
  let elements = 0;
  let i = 0;
  const skipPast = (mark: string) => {
    const at = xml.indexOf(mark, i);
    if (at < 0) throw broken();
    i = at + mark.length;
  };
  while (i < xml.length) {
    if (xml[i] !== "<") {
      let next = xml.indexOf("<", i);
      if (next < 0) next = xml.length;
      if (depth > 0) on.text?.(decode(xml.slice(i, next)));
      i = next;
    } else if (xml.startsWith("<!--", i)) skipPast("-->");
    else if (xml.startsWith("<![CDATA[", i)) {
      const from = i + 9;
      skipPast("]]>");
      on.text?.(xml.slice(from, i - 3));
    } else if (xml[i + 1] === "?" || xml[i + 1] === "!") skipPast(">");
    else {
      // the end of the tag: the first `>` outside an attribute value
      let at = i + 1;
      for (let quote = ""; at < xml.length; at += 1) {
        const c = xml[at]!;
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === ">") break;
      }
      if (at >= xml.length) throw broken();
      let tag = xml.slice(i + 1, at);
      i = at + 1;
      if (tag[0] === "/") {
        depth -= 1;
        on.close?.(local(tag.slice(1).trim()));
        continue;
      }
      const selfClosing = tag.endsWith("/");
      if (selfClosing) tag = tag.slice(0, -1);
      const name = local(/^[^\s]*/.exec(tag)![0]);
      const attrs: Record<string, string> = {};
      for (const m of tag.matchAll(/\s([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
        attrs[m[1]!] = decode(m[2] ?? m[3] ?? "");
      elements += 1;
      on.open?.(name, attrs);
      if (selfClosing) on.close?.(name);
      else depth += 1;
    }
  }
  if (depth !== 0 || elements === 0) throw broken();
}
