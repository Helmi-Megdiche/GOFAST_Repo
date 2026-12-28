import { readFileSync } from "node:fs";

/** Groups that neither phone app shows: the whole catalogue is in a bundle when a text of theirs is. */
const FOREIGN_GROUPS = ["backoffice", "woocommercePlugin"];

const catalog = JSON.parse(
  readFileSync(new URL("../src/messages/fr.json", import.meta.url), "utf8"),
);
const leaves = (value) =>
  typeof value === "string" ? [value] : Object.values(value).flatMap(leaves);

/** The longest text a minifier writes as it is: no accent, quote or mark. */
const probe = (group) => {
  const plain = leaves(catalog[group]).filter((text) => /^[A-Za-z0-9 .,:-]{20,}$/.test(text));
  if (plain.length === 0) throw new Error(`foreign-texts: no text of "${group}" can be looked for`);
  return plain.reduce((longest, text) => (text.length > longest.length ? text : longest));
};

/** X1: the groups of the other apps found in a built script. The two `check:dist` read it. */
export const foreignGroupsIn = (script) =>
  FOREIGN_GROUPS.filter((group) => script.includes(probe(group)));
