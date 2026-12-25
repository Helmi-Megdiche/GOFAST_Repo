import { createKeystoreVault } from "@fastgo/native/session-token";

/** The driver's place in the Android Keystore. Changing the prefix would sign every phone out. */
export const createDriverVault = () => createKeystoreVault({ prefix: "gofast.driver." });

/** #612: the offline copy, encrypted by the Keystore like the token. */
export const createOfflineVault = () => createKeystoreVault({ prefix: "gofast.driver.offline." });
