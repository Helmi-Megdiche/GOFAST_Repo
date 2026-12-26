import { domainConfig } from "@fastgo/config/eslint/domain";
import { regexpConfig } from "@fastgo/config/eslint/regexp";

export default [...domainConfig(), ...regexpConfig];
