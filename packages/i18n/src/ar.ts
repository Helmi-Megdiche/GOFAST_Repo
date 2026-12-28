import raw from "./messages/ar.json" with { type: "json" };
import { withBrand } from "./brand";

export default withBrand(raw);
