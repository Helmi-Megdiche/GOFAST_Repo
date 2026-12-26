import { baseConfig } from "@fastgo/config/eslint/base";
import { regexpConfig } from "@fastgo/config/eslint/regexp";

export default [{ ignores: ["dist/**", "src/generated/**"] }, ...baseConfig(), ...regexpConfig];
