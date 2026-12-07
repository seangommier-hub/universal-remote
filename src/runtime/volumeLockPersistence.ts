import AsyncStorage from "@react-native-async-storage/async-storage";
import { logger } from "../core/logging/logger";

const LOG_SCOPE = "volumeLockPersistence";
const VOLUME_LOCK_KEY = "hearth.volumeLock.v1";

/** This phone's volume locks: screen device id -> device id its volume keys drive (ADR-HEARTH-240). */
export type VolumeLocks = Record<string, string>;

export async function loadVolumeLocks(): Promise<VolumeLocks> {
  try {
    const raw = await AsyncStorage.getItem(VOLUME_LOCK_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch (error) {
    logger.warn(LOG_SCOPE, "could not read volume locks, starting empty", { error: String(error) });
    return {};
  }
}

/** Sets (or, with null, clears) one device's lock and saves the whole map. */
export async function saveVolumeLock(deviceId: string, targetId: string | null): Promise<VolumeLocks> {
  const locks = await loadVolumeLocks();
  if (targetId) locks[deviceId] = targetId;
  else delete locks[deviceId];
  await AsyncStorage.setItem(VOLUME_LOCK_KEY, JSON.stringify(locks));
  return locks;
}
