import { baseConfig } from "@fastgo/config/eslint/base";

// vendor/: the PHP checker (composer), never shipped.
export default [{ ignores: ["vendor/**"] }, ...baseConfig()];
