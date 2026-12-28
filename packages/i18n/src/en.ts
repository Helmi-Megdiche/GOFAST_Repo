import raw from "./messages/en.json" with { type: "json" };
import { withBrand } from "./brand";

export default withBrand(raw);
