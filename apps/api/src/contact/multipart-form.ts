import { randomUUID } from "node:crypto";

export type FormFile = { name?: string; filename: string; type: string; bytes: Buffer };

/** For the tests: a `multipart/form-data` body, written by hand (no client library decides what is valid). */
export function multipartForm(
  fields: Record<string, string | string[]>,
  files: FormFile[] = [],
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----fastgo${randomUUID().replaceAll("-", "")}`;
  const parts: Buffer[] = [];
  for (const [name, values] of Object.entries(fields))
    for (const value of [values].flat())
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
          "utf8",
        ),
      );
  for (const f of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.name ?? "file"}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`,
        "utf8",
      ),
      f.bytes,
      Buffer.from("\r\n"),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}

/** A file of exactly `size` bytes that starts with `head`. */
export const fileOf = (head: Buffer, size: number): Buffer =>
  Buffer.concat([head, Buffer.alloc(size - head.length, 0x20)]);
