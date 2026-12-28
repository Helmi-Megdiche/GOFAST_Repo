import raw from "./messages/fr.json" with { type: "json" };
import { withBrand } from "./brand";

// PURE: a page that imports only a date helper from the package must not carry the catalogs.
export default /* @__PURE__ */ withBrand(raw);
