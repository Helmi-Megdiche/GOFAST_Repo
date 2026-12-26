/**
 * CMD-02: what is asked of the search server for a typed address, and how its answers are ordered. Pure. People type more than a
 * street ("12 rue X, imm. Y, 3e étage, en face de Z") and Photon answers nothing when one word is unknown, so the street is also asked
 * alone, near the délégation the text names.
 */

/** A délégation as the search needs it: its names, and a box in degrees. */
export type SearchZone = {
  id: string;
  names: string[];
  box: { minLng: number; minLat: number; maxLng: number; maxLat: number };
};
export type Ask = { q: string; box?: SearchZone["box"] };
export type Candidate = { name: string; street?: string; area: string; zoneId: string | null };

export const isArabic = (text: string): boolean => /\p{Script=Arabic}/u.test(text);

/** Lower case, no accents, one form for the Arabic letters people swap, single spaces. */
export function fold(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0640]/g, "")
    .toLowerCase()
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const WAY =
  /(?:^|[\s\d])(rue|avenue|ave|av|route|rte|boulevard|bvd|bd|impasse|place|street|road|شارع|نهج|طريق|ساحة|زنقة)(?=[\s.])/iu;
/** From here on the text says where the door is, not which street. */
const DOOR =
  /(?:^|\s)(?:imm(?:euble)?|r[ée]s(?:idence)?|bloc|app(?:t|artement)?|(?:\d+\s*(?:er|e|[èe]me)\s+)?[ée]tage|magasin|local|bureau|lot|n[°o]|km|en face|face|pr[èe]s|[aà] c[oô]t[ée]|derri[èe]re|devant|proche|next to|near|behind|floor|عمارة|طابق|شقة|إقامة|اقامة|قرب|بجانب|أمام|امام|مقابل|خلف|وراء)(?=[\s.\d]|$).*$/iu;
const GENERIC = new Set(
  "rue avenue ave av route rte boulevard bvd bd impasse place street road de du des la le les l d el al cite the of شارع نهج طريق ساحه زنقه حي".split(
    " ",
  ),
);
const SHORT: [RegExp, string][] = [
  [/^ave?\.?(?=\s)\s*/iu, "avenue "],
  [/^b(?:v)?d\.?(?=\s)\s*/iu, "boulevard "],
  [/^rte\.?(?=\s)\s*/iu, "route "],
];

/** A door number: "12", "12bis", "5 bis", "12b", "12-14". */
const NUMBER = "([\\d٠-٩]{1,4})(?:\\s*(?:bis|ter)|[a-z])?(?:-[\\d٠-٩]{1,4})?";
const DOOR_ALONE = new RegExp(`^${NUMBER}$`, "iu");
/** A door number that opens a text without a street word. */
const DOOR_NUMBER = new RegExp(`^${NUMBER}(?=\\s+\\p{L})`, "iu");

const clean = (text: string) => text.replace(/\s+/gu, " ").trim();

/** The street part of a typed address, letter for letter as typed (single spaces). */
function typedPart(text: string): string {
  const parts = text
    .replace(/\([^)]*\)?/gu, ",")
    .split(/[,،;\n]|\s[-–/]\s/u)
    .map(clean)
    .filter(Boolean);
  const part =
    parts.find((candidate) => WAY.test(`${candidate} `)) ??
    parts.find((candidate) => {
      const left = clean(candidate.replace(DOOR, ""));
      return /\p{L}/u.test(left) && !DOOR_ALONE.test(left);
    }) ??
    parts[0] ??
    "";
  const at = WAY.exec(`${part} `);
  let main = at ? part.slice(at.index).replace(/^[\s\d]+/u, "") : part;
  main = clean(main.replace(DOOR, "")) || main;
  // "شارع X 32" and "rue X 12": a door number. "Rue 8603" and "El Menzah 6" keep theirs.
  // eslint-disable-next-line regexp/no-super-linear-move -- main is part of the typed text: at most 200 characters by contract
  if (at && words(main.replace(/\d+$/u, "")).length > 0) main = main.replace(/\s+\d{1,3}$/u, "");
  return main;
}

/** The street (or the quarter, or the place) in a typed address, without door number, building and directions. */
export function mainPart(text: string): string {
  return SHORT.reduce((main, [short, long]) => main.replace(short, long), typedPart(text));
}

/** The délégation a text names, the longest name first. */
export function namedZone<Z extends SearchZone>(text: string, zones: Z[]): Z | null {
  const whole = ` ${fold(text)} `;
  let best: { zone: Z; length: number } | null = null;
  for (const zone of zones)
    for (const name of zone.names) {
      const folded = fold(name);
      if (folded.length > (best?.length ?? 2) && whole.includes(` ${folded} `))
        best = { zone, length: folded.length };
    }
  return best?.zone ?? null;
}

const words = (text: string) =>
  fold(text)
    .split(" ")
    .filter((word) => word && !GENERIC.has(word));

/** The main part without the name of its délégation, unless nothing is left ("avenue de Carthage"). */
function withoutZone(main: string, zone: SearchZone): string {
  for (const name of [...zone.names].sort((a, b) => b.length - a.length)) {
    const tail = main.length - name.length;
    if (tail > 0 && fold(main.slice(tail)) === fold(name)) {
      const rest = clean(main.slice(0, tail));
      if (words(rest).length > 0) return rest;
    }
  }
  return main;
}

/** The box around every served zone. */
const servedBox = (zones: SearchZone[]): SearchZone["box"] => ({
  minLng: Math.min(...zones.map((zone) => zone.box.minLng)),
  minLat: Math.min(...zones.map((zone) => zone.box.minLat)),
  maxLng: Math.max(...zones.map((zone) => zone.box.maxLng)),
  maxLat: Math.max(...zones.map((zone) => zone.box.maxLat)),
});

/** At most three questions: the text as typed, its street in the named délégation (else in the served area), its street anywhere. */
export function asks(text: string, zones: SearchZone[]): Ask[] {
  const typed = clean(text);
  if (!/\p{L}{2}/u.test(fold(typed))) return [];
  const main = mainPart(text);
  const zone = namedZone(text, zones);
  const list: Ask[] = [{ q: typed }];
  if (zone) list.push({ q: withoutZone(main, zone), box: zone.box });
  else if (zones.length) list.push({ q: main, box: servedBox(zones) });
  if (fold(main) !== fold(typed)) list.push({ q: main });
  return list;
}

/** Best first: the words of the street found in the name, then the named délégation, then the search server's own order. */
export function rank<C extends Candidate>(text: string, zones: SearchZone[], lists: C[][]): C[] {
  const zone = namedZone(text, zones);
  const main = mainPart(text);
  const wanted = words(zone ? withoutZone(main, zone) : main);
  const score = (candidate: C, place: number) => {
    const named = `${candidate.name} ${candidate.street ?? ""}`;
    const have = words(`${named} ${candidate.area}`);
    const found = wanted.filter((word) => have.some((other) => other.startsWith(word))).length;
    // A name known only in the other script cannot be compared: half, the search server did match it.
    const same = isArabic(named) === isArabic(main);
    return (
      (wanted.length ? Math.max(found / wanted.length, same ? 0 : 0.5) : 0) +
      (zone && candidate.zoneId === zone.id ? 0.5 : 0) +
      (candidate.zoneId ? 0.1 : 0) -
      place * 0.02
    );
  };
  return lists
    .flatMap((list) =>
      list.map((candidate, place) => ({ candidate, score: score(candidate, place) })),
    )
    .sort((a, b) => b.score - a.score)
    .map(({ candidate }) => candidate);
}

/** Between two pieces of a typed address. */
const BETWEEN = /([,،;()\n]|\s[-–/]\s)/u;

/** The pieces that are nothing but one of these names (a postcode or "à" beside it goes too), without the punctuation they leave. */
function withoutNames(text: string, names: string[]): string {
  const gone = new Set(names.map(fold));
  const pieces = text.split(BETWEEN);
  const kept = pieces.map((piece) => {
    const name = fold(piece);
    return gone.has(name) || gone.has(name.replace(/^a |^\d{4} | \d{4}$/gu, "")) ? " " : piece;
  });
  if (kept.every((piece, place) => piece === pieces[place])) return text;
  return kept
    .join("")
    .replace(/\(\s*\)/gu, "")
    .replace(/([,،;]|\s[-–/])(?:\s*[,،;]|\s+[-–/](?=\s))+/gu, "$1")
    .replace(/(?:[,،;]|\s[-–/])\s*\)/gu, ")");
}

/**
 * What the field becomes: the place instead of the typed street; the door number, building and directions stay as typed. `elsewhere`:
 * the names of a délégation the text gives and the place is not in, which go when they stand alone ("Résidence Carthage" stays).
 */
export function pickedText(typed: string, name: string, elsewhere: string[] = []): string {
  const text = clean(typed);
  const part = typedPart(text);
  const at = part ? text.indexOf(part) : -1;
  if (at < 0) return name;
  // "12 bourguiba": kept, unless the number is the place's own ("14 janvier").
  const number = DOOR_NUMBER.exec(part);
  const door = number && !fold(name).split(" ").includes(fold(number[1]!)) ? `${number[0]} ` : "";
  const before = withoutNames(text.slice(0, at), elsewhere).replace(/^[\s,،;/–-]+/u, "");
  // eslint-disable-next-line regexp/no-super-linear-move -- part of the typed text: at most 200 characters by contract
  const after = withoutNames(text.slice(at + part.length), elsewhere).replace(/[\s,،;/–-]+$/u, "");
  return clean(`${before}${door}${name}${after}`);
}
