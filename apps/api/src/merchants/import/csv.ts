import { type Row, rowCollector, SheetError } from "./sheet.ts";

/** `;` when the header line holds more of them than commas (outside quotes), else `,`. */
function delimiterOf(text: string): "," | ";" {
  let quoted = false;
  let commas = 0;
  let semicolons = 0;
  for (const c of text) {
    if (c === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (c === "\n" || c === "\r") break;
    else if (c === ",") commas += 1;
    else if (c === ";") semicolons += 1;
  }
  return semicolons > commas ? ";" : ",";
}

/**
 * RFC 4180 with `;` or `,`, a BOM, CRLF, LF or CR. UTF-8 only. A line number is the row of a spreadsheet: a line break
 * inside quotes does not start a new one.
 */
export function parseCsv(bytes: Uint8Array, maxDataLines: number): Row[] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); // the decoder drops the BOM
  } catch {
    throw new SheetError("unreadable");
  }
  const delimiter = delimiterOf(text);
  const out = rowCollector(maxDataLines);
  let cells: string[] = [];
  let cell = "";
  let line = 1;
  const end = () => {
    cells.push(cell);
    out.add(line, cells);
    cells = [];
    cell = "";
    line += 1;
  };
  // The next place where a cell or a row can end, so a long cell is sliced, not appended character by character.
  const stop = delimiter === "," ? /[,\r\n]/g : /[;\r\n]/g;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"' && cell === "") {
      for (;;) {
        const close = text.indexOf('"', i + 1);
        if (close < 0) throw new SheetError("unreadable");
        cell += text.slice(i + 1, close);
        i = close + 1;
        if (text[i] !== '"') break;
        cell += '"';
      }
    } else if (c === delimiter) {
      cells.push(cell);
      cell = "";
      i += 1;
    } else if (c === "\r" || c === "\n") {
      i += c === "\r" && text[i + 1] === "\n" ? 2 : 1;
      end();
    } else {
      stop.lastIndex = i;
      const next = stop.exec(text)?.index ?? text.length;
      cell += text.slice(i, next);
      i = next;
    }
  }
  if (cell !== "" || cells.length > 0) end();
  return out.rows;
}
