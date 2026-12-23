// Test helper: an in-memory TokenVault. Only tests import it.
import type { StoredToken, TokenVault } from "./session-token";

export function memoryVault(initial: unknown = null) {
  const state = { stored: initial as StoredToken | null };
  const vault: TokenVault = {
    read: async () => state.stored,
    write: async (value) => {
      state.stored = value;
    },
    clear: async () => {
      state.stored = null;
    },
  };
  return { vault, state };
}
