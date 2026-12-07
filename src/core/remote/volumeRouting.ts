import { CapabilityId } from "../types/Capability";
import { Device } from "../types/Device";

// ADR-HEARTH-240 (volume lock, a Harmony/SofaBaton staple): on a TV wired to a soundbar or receiver, the volume and
// mute keys should always drive the speaker that actually makes the sound, without switching screens. Phone-only
// setting kept per TV; every other key still goes to the TV.

export const ROUTED_VOLUME_CAPABILITIES: ReadonlySet<CapabilityId> = new Set(["volumeUp", "volumeDown", "mute"]);

/** Devices that can take this TV's volume keys: anything else in the household with both volume steps. */
export function volumeTargetCandidates(device: Device, devices: Device[]): Device[] {
  return devices.filter((d) => d.id !== device.id && d.capabilities.includes("volumeUp") && d.capabilities.includes("volumeDown"));
}

/**
 * Which device a key goes to. Only volume/mute are rerouted, only to a locked device that is still in the household
 * and declares that exact capability; anything else, or a stale lock, falls back to the screen's own device.
 */
export function routeKey(capability: CapabilityId, device: Device, lockedTargetId: string | null, devices: Device[]): string {
  if (!lockedTargetId || !ROUTED_VOLUME_CAPABILITIES.has(capability)) return device.id;
  const target = devices.find((d) => d.id === lockedTargetId);
  return target && target.id !== device.id && target.capabilities.includes(capability) ? target.id : device.id;
}

/** Cycles the lock: this TV → each candidate in order → back to this TV (null). */
export function nextVolumeTarget(current: string | null, candidates: Device[]): string | null {
  if (candidates.length === 0) return null;
  const at = current ? candidates.findIndex((d) => d.id === current) : -1;
  return at + 1 < candidates.length ? candidates[at + 1].id : null;
}
