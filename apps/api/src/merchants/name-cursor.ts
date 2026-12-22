// The keyset cursor of the company lists (MER9): `[legal_name, id]` of the last row of a page.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const nameCursorOf = (name: string, id: string): string =>
  Buffer.from(JSON.stringify([name, id]), "utf8").toString("base64url");

/** null when the text is not a cursor this module gave. */
export const readNameCursor = (cursor: string): [string, string] | null => {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(v) || v.length !== 2 || !v.every((x) => typeof x === "string")) return null;
    const [name, id] = v as [string, string];
    return UUID.test(id) && !name.includes("\0") ? [name, id] : null;
  } catch {
    return null;
  }
};
