import { setKnownPaths } from "@/lib/app-links";

/**
 * The website paths the reused screens may link to and the app has: a path not here shows no link.
 * The claims and invoices screens add theirs ("/compte/reclamations/nouvelle", "/compte/factures").
 */
const PATHS = new Set<string>(["/compte/commandes"]);

setKnownPaths((path) => PATHS.has(path));
