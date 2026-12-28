import type { CallPort, DriverAuthPort } from "../ports";

/** The mock rings nobody: a signed-in driver's call starts. */
export function createMockCallPort(auth: Pick<DriverAuthPort, "currentSession">): CallPort {
  return { call: async () => (auth.currentSession() ? "ringing" : "failed") };
}
