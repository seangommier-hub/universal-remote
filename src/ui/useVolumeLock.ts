import { useCallback, useEffect, useState } from "react";
import { logger } from "../core/logging/logger";
import { nextVolumeTarget, routeKey, volumeTargetCandidates } from "../core/remote/volumeRouting";
import { CapabilityId } from "../core/types/Capability";
import { Device } from "../core/types/Device";
import { loadVolumeLocks, saveVolumeLock } from "../runtime/volumeLockPersistence";

/** This screen's volume lock (ADR-HEARTH-240): where volume/mute go, and a tap to cycle it. */
export function useVolumeLock(device: Device, devices: Device[]) {
  const [lockedTargetId, setLockedTargetId] = useState<string | null>(null);
  const candidates = volumeTargetCandidates(device, devices);

  useEffect(() => {
    let alive = true;
    loadVolumeLocks().then((locks) => {
      if (alive) setLockedTargetId(locks[device.id] ?? null);
    });
    return () => {
      alive = false;
    };
  }, [device.id]);

  const cycle = useCallback(() => {
    const next = nextVolumeTarget(lockedTargetId, candidates);
    setLockedTargetId(next);
    saveVolumeLock(device.id, next).catch((err) => logger.warn("useVolumeLock", "could not save volume lock", { message: String(err) }));
  }, [lockedTargetId, candidates, device.id]);

  const target = candidates.find((d) => d.id === lockedTargetId) ?? null;
  return {
    /** Device id a key should go to. */
    route: (capability: CapabilityId) => routeKey(capability, device, lockedTargetId, devices),
    /** The locked speaker, or null when volume stays on this device. */
    target,
    /** False when there's nothing else to send volume to, which hides the control. */
    available: candidates.length > 0,
    cycle,
  };
}
