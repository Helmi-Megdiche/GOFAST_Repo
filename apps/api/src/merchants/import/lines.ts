import { cleanFreeText, normalizePhone } from "@fastgo/domain";
import { ApiError, type FieldError } from "../../http/errors.ts";
import { fold } from "../../text/fold.ts";

/** PROVISIONAL (MER5): the header names of each column (French or English), normalised as `headerKey` does. */
const NAMES = {
  name: ["nom", "name"],
  phone: ["telephone", "phone"],
  address: ["adresse", "address"],
  city: ["ville", "city"],
  content: ["contenu", "content"],
  weight_kg: ["poidskg", "weightkg"],
  cod_tnd: ["codtnd"],
  landmark: ["repere", "landmark"],
  instructions: ["instructions"],
} as const;
export type Column = keyof typeof NAMES;
export type Columns = Partial<Record<Column, number>>;
/** SEC8: read as typed; every other column is a text, read clean (a file does not come through a body of the contract). */
const AS_TYPED: readonly Column[] = ["phone", "weight_kg", "cod_tnd"];
const REQUIRED: Column[] = ["name", "phone", "address", "city", "content", "weight_kg"];
/** The longest text of a cell (the contract: `tooLong`). */
export const MAX_CELL = 300;

const headerKey = (s: string) => fold(s.slice(0, 100)).replace(/[\s_-]/g, "");

/** Where each column is (the first of two with one name); 400 `columns.<name>` for every required one that is missing. */
export function columnsOf(header: string[]): Columns {
  const out: Columns = {};
  header.forEach((cell, i) => {
    const key = headerKey(cell);
    const found = (Object.keys(NAMES) as Column[]).find((c) =>
      (NAMES[c] as readonly string[]).includes(key),
    );
    if (found) out[found] ??= i;
  });
  const missing = REQUIRED.filter((c) => out[c] === undefined);
  if (missing.length > 0)
    throw new ApiError(
      "VALIDATION_FAILED",
      missing.map((c) => ({ name: `columns.${c}`, reason: "required" })),
    );
  return out;
}

export type Zone = { id: string; name: string; name_ar: string; name_en: string };
/** The délégations by each of their names; a name that two of them share finds none. */
export function zoneIndex(zones: Zone[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const z of zones)
    for (const name of [z.name, z.name_ar, z.name_en]) {
      const key = fold(name);
      out.set(key, out.has(key) && out.get(key) !== z.id ? null : z.id);
    }
  return out;
}

/** The name cell of the example line of the downloaded template (apps/web/public/templates). */
const EXAMPLE_NAME = fold("EXEMPLE - à supprimer");

/**
 * A decimal with at most 3 decimals (dot or comma) as an integer of thousandths: kilograms to grams, dinars to millimes.
 * Read from the digits, never through a float. Null when it is not such a number.
 */
export function thousandths(text: string): number | null {
  const m = /^(\d{1,12})(?:[.,](\d{1,3}))?$/.exec(text);
  return m ? Number(m[1]) * 1000 + Number((m[2] ?? "").padEnd(3, "0")) : null;
}

export type LineValue = {
  name: string;
  phone: string;
  address: string;
  landmark: string;
  instructions: string;
  content: string;
  zoneId: string;
  weightG: number;
  codMillimes: number;
};

/** One data line: what the order takes, or why the line is refused (one error for each bad column, in the contract's order). */
export function readLine(
  cells: string[],
  columns: Columns,
  zones: Map<string, string | null>,
): { value: LineValue | null; errors: FieldError[] } {
  const errors: FieldError[] = [];
  const bad = (name: Column, reason: string) => {
    errors.push({ name, reason });
  };
  /** The trimmed cell; "" for a cell already explained (empty and required, too long, a NUL). */
  const text = (name: Column, required: boolean): string => {
    const i = columns[name];
    const cell = i === undefined ? "" : (cells[i] ?? "");
    const v = (AS_TYPED.includes(name) ? cell : cleanFreeText(cell)).trim();
    if (v.includes("\u0000")) bad(name, "invalid");
    else if (v.length > MAX_CELL) bad(name, "tooLong");
    else if (v === "" && required) bad(name, "required");
    else return v;
    return "";
  };
  const name = text("name", true);
  if (fold(name) === EXAMPLE_NAME)
    return { value: null, errors: [{ name: "name", reason: "exampleLine" }] };
  const typed = text("phone", true);
  const phone = typed ? normalizePhone(typed) : null;
  if (typed && !phone) bad("phone", "invalid");
  const address = text("address", true);
  const city = text("city", true);
  const zoneId = city ? zones.get(fold(city)) : null;
  if (city && !zoneId) bad("city", "outOfZone");
  const content = text("content", true);
  const weight = text("weight_kg", true);
  const weightG = weight ? thousandths(weight) : null;
  if (weight && weightG === null) bad("weight_kg", "notNumber");
  else if (weightG === 0) bad("weight_kg", "invalid");
  const cod = text("cod_tnd", false);
  const codMillimes = cod ? thousandths(cod) : 0;
  if (codMillimes === null) bad("cod_tnd", "notNumber");
  const landmark = text("landmark", false);
  const instructions = text("instructions", false);
  if (errors.length > 0) return { value: null, errors };
  return {
    value: {
      name,
      phone: phone!,
      address,
      landmark,
      instructions,
      content,
      zoneId: zoneId!,
      weightG: weightG!,
      codMillimes: codMillimes!,
    },
    errors,
  };
}
