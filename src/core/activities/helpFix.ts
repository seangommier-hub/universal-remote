import { Activity, CommandStep, PowerTarget } from "../types/Activity";
import { CapabilityId } from "../types/Capability";
import { Device } from "../types/Device";

// ADR-HEARTH-240 (Harmony's Help button, the feature its owners missed most). An activity can "succeed" step by step and
// still leave the room wrong: an IR code that never arrived, a TV that ignored a toggle, the wrong input. The runner
// can't see that, so the person is asked, one device at a time, and only the fix for what they say is wrong is sent.

/** What Help/Fix can offer for one device in an activity. */
export interface HelpFixDevice {
  deviceId: string;
  name: string;
  /** What the activity meant to leave this device as; null when it has no power step. */
  powerTarget: PowerTarget | null;
  /** Sent when the person says the device is in the wrong power state. Null when the device can't do that direction. */
  powerFix: CommandStep | null;
  /** The activity's own input/app steps for this device, re-sent in order when the person says it's on the wrong input. */
  inputFix: CommandStep[];
}

const INPUT_CAPABILITIES: ReadonlySet<CapabilityId> = new Set(["inputSelection", "launchApp"]);

function stepPowerTarget(step: CommandStep): PowerTarget | null {
  if (step.capability === "powerOn") return "on";
  if (step.capability === "powerOff") return "off";
  if (step.capability === "power" && step.ensure) return step.ensure;
  return null;
}

/**
 * The fix for a device the person says is in the wrong power state. Prefers the discrete command; otherwise the plain
 * toggle, which is safe here precisely because the person has just told us the device is in the opposite state.
 */
export function powerFixFor(device: Pick<Device, "id" | "capabilities">, target: PowerTarget): CommandStep | null {
  const discrete: CapabilityId = target === "on" ? "powerOn" : "powerOff";
  if (device.capabilities.includes(discrete)) return { kind: "command", deviceId: device.id, capability: discrete };
  if (device.capabilities.includes("power")) return { kind: "command", deviceId: device.id, capability: "power" };
  return null;
}

/**
 * One entry per device the activity powers or switches input on, in the order the activity first touches them. The
 * power target is the activity's last power step for that device (a "turn off, then on" sequence ends on). Devices the
 * activity only nudges (volume, play) have nothing to fix and are left out, as are devices no longer in the household.
 */
export function helpFixDevicesFor(activity: Activity, devices: Device[]): HelpFixDevice[] {
  const order: string[] = [];
  const targets = new Map<string, PowerTarget>();
  const inputs = new Map<string, CommandStep[]>();
  for (const step of activity.steps) {
    if (step.kind !== "command") continue;
    const target = stepPowerTarget(step);
    const isInput = INPUT_CAPABILITIES.has(step.capability);
    if (!target && !isInput) continue;
    if (!order.includes(step.deviceId)) order.push(step.deviceId);
    if (target) targets.set(step.deviceId, target);
    if (isInput) inputs.set(step.deviceId, [...(inputs.get(step.deviceId) ?? []), { kind: "command", deviceId: step.deviceId, capability: step.capability, args: step.args }]);
  }
  return order.reduce<HelpFixDevice[]>((acc, deviceId) => {
    const device = devices.find((d) => d.id === deviceId);
    if (!device) return acc;
    const powerTarget = targets.get(deviceId) ?? null;
    acc.push({ deviceId, name: device.name, powerTarget, powerFix: powerTarget ? powerFixFor(device, powerTarget) : null, inputFix: inputs.get(deviceId) ?? [] });
    return acc;
  }, []);
}

/** The question for one device, phrased around what the activity meant to do. */
export function helpFixQuestion(entry: HelpFixDevice): string {
  if (entry.powerTarget === "off") return `Is the ${entry.name} off?`;
  if (entry.powerTarget === "on") return `Is the ${entry.name} on?`;
  return `Is the ${entry.name} on the right input?`;
}
