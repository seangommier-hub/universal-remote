import type { FccConnection } from "../runnerConfig";

let connection: FccConnection | null = null;

/** Sets the Family Command Center connection every driver's FCC fallback will use. */
export function setFccConnection(next: FccConnection | null): void {
  connection = next;
}

/** Replaces src/discovery/familyCommandCenterConfig.ts's loader, reading the runner's config instead of AsyncStorage/SecureStore. */
export async function loadFamilyCommandCenterConfig(): Promise<FccConnection | null> {
  return connection;
}

/** Demo-mode only (src/demo/demoRuntime.ts); the runner is never in demo mode, so reaching this is a bug and fails loudly. */
export async function saveFamilyCommandCenterConfig(): Promise<void> {
  throw new Error("The runner never saves Family Command Center config; it is read-only from its own config file.");
}

/** ADR-HEARTH-238: the app's Keychain-safe loader (ADR-HEARTH-232/234). The runner has no Keychain,
 * so it is the same read. Missing here, every runner build since ADR-HEARTH-232 failed to bundle. */
export async function loadFamilyCommandCenterConfigSafely(): Promise<FccConnection | null> {
  return connection;
}
