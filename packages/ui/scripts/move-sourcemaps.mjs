// #32: `node move-sourcemaps.mjs <dest> <built dir>...` moves every source map of a build into <dest>, out of what is served or
// shipped. Each map takes the name of its file as the error tracker prints it (`<file>.map`, infra/compose/where.sh): Turbopack names
// its maps apart from their chunks, so the file's own `sourceMappingURL` says which is which.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

const [dest, ...dirs] = process.argv.slice(2);
if (!dest || dirs.length === 0) {
  console.error("usage: node move-sourcemaps.mjs <dest> <built dir>...");
  process.exit(2);
}
mkdirSync(dest, { recursive: true });

/** Target name to the maps that claim it. */
const claims = new Map();
const maps = [];
for (const dir of dirs) {
  for (const entry of readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, entry);
    if (file.endsWith(".map")) maps.push(file);
    if (!/\.(m|c)?js$/.test(file)) continue;
    const url = /\/\/# sourceMappingURL=([^\s"'`]+)\s*$/.exec(
      readFileSync(file, "utf8").slice(-500),
    )?.[1];
    // Without a comment ("hidden" maps of Vite) the map is beside the file, under its name.
    const map = url ? path.join(path.dirname(file), decodeURIComponent(url)) : `${file}.map`;
    if (!existsSync(map)) continue;
    const name = `${/[\w.~-]*$/.exec(path.basename(file))[0]}.map`;
    claims.set(name, [...(claims.get(name) ?? []), map]);
  }
}
let kept = 0;
for (const [name, sources] of claims) {
  // Two files of one name (Next's small entry files): no map is better than the wrong one.
  if (new Set(sources.map((source) => readFileSync(source, "utf8"))).size > 1) continue;
  copyFileSync(sources[0], path.join(dest, name));
  kept += 1;
}
for (const map of maps) rmSync(map);
console.log(`move-sourcemaps: ${kept} map(s) kept, ${maps.length} removed from the build.`);
