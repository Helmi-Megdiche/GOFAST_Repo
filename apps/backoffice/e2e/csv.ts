/** A CSV of the platform as rows of fields (`;`, quotes doubled, CRLF after every row), without its BOM. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [[""]];
  const add = (row: string[], c: string) => row.push(row.pop()! + c);
  let quoted = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const row = rows.at(-1)!;
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') add(row, s[++i]!);
      else if (c === '"') quoted = false;
      else add(row, c);
    } else if (c === '"') quoted = true;
    else if (c === ";") row.push("");
    else if (c === "\r" && s[i + 1] === "\n") {
      i++;
      // The CRLF after the last row starts no other one.
      if (i < s.length - 1) rows.push([""]);
    } else add(row, c);
  }
  return rows;
}
