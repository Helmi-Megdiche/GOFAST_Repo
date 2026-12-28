import raw from "./messages/fr.json" with { type: "json" };
import { withBrand } from "./brand";

export default withBrand(raw);
