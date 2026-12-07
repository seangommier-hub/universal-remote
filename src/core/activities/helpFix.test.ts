import { helpFixDevicesFor, helpFixQuestion, powerFixFor } from "./helpFix";
import { Activity, ActivityStep } from "../types/Activity";
import { Device } from "../types/Device";

const lg: Device = { id: "tv", name: "Living Room TV", category: "tv", manufacturer: "LG", driverId: "lg", capabilities: ["powerOn", "powerOff", "inputSelection", "launchApp"] };
const soundbar: Device = { id: "bar", name: "Soundbar", category: "audio", manufacturer: "Yamaha", driverId: "yamaha", capabilities: ["power", "volumeUp"] };
const lamp: Device = { id: "lamp", name: "Lamp", category: "lighting", manufacturer: "Hue", driverId: "hue", capabilities: ["power"] };

function activity(steps: ActivityStep[]): Activity {
  return { id: "watch", name: "Watch TV", steps, version: 1, updatedAt: "2026-12-06T00:00:00.000Z" };
}

describe("powerFixFor", () => {
  test("prefers the discrete command", () => {
    expect(powerFixFor(lg, "on")).toEqual({ kind: "command", deviceId: "tv", capability: "powerOn" });
    expect(powerFixFor(lg, "off")).toEqual({ kind: "command", deviceId: "tv", capability: "powerOff" });
  });

  test("falls back to the plain toggle, safe because the person said it's the wrong way", () => {
    expect(powerFixFor(soundbar, "on")).toEqual({ kind: "command", deviceId: "bar", capability: "power" });
  });

  test("null when the device can't be powered", () => {
    expect(powerFixFor({ id: "x", capabilities: ["volumeUp"] }, "on")).toBeNull();
  });
});

describe("helpFixDevicesFor", () => {
  test("lists powered and input-switched devices in first-touch order with their fixes", () => {
    const entries = helpFixDevicesFor(
      activity([
        { kind: "command", deviceId: "bar", capability: "power", ensure: "on" },
        { kind: "command", deviceId: "tv", capability: "powerOn" },
        { kind: "delay", ms: 2000 },
        { kind: "command", deviceId: "tv", capability: "inputSelection", args: { input: "HDMI_2" } },
        { kind: "command", deviceId: "bar", capability: "volumeUp" },
      ]),
      [lg, soundbar]
    );
    expect(entries).toEqual([
      { deviceId: "bar", name: "Soundbar", powerTarget: "on", powerFix: { kind: "command", deviceId: "bar", capability: "power" }, inputFix: [] },
      {
        deviceId: "tv",
        name: "Living Room TV",
        powerTarget: "on",
        powerFix: { kind: "command", deviceId: "tv", capability: "powerOn" },
        inputFix: [{ kind: "command", deviceId: "tv", capability: "inputSelection", args: { input: "HDMI_2" } }],
      },
    ]);
  });

  test("the last power step wins", () => {
    const [entry] = helpFixDevicesFor(activity([{ kind: "command", deviceId: "tv", capability: "powerOff" }, { kind: "command", deviceId: "tv", capability: "powerOn" }]), [lg]);
    expect(entry.powerTarget).toBe("on");
  });

  test("a plain toggle with no ensure has no known target, so nothing to fix", () => {
    expect(helpFixDevicesFor(activity([{ kind: "command", deviceId: "lamp", capability: "power" }]), [lamp])).toEqual([]);
  });

  test("leaves out devices no longer in the household", () => {
    expect(helpFixDevicesFor(activity([{ kind: "command", deviceId: "gone", capability: "powerOn" }]), [lg])).toEqual([]);
  });
});

describe("helpFixQuestion", () => {
  test("asks about the state the activity meant to leave", () => {
    expect(helpFixQuestion({ deviceId: "tv", name: "TV", powerTarget: "on", powerFix: null, inputFix: [] })).toBe("Is the TV on?");
    expect(helpFixQuestion({ deviceId: "tv", name: "TV", powerTarget: "off", powerFix: null, inputFix: [] })).toBe("Is the TV off?");
    expect(helpFixQuestion({ deviceId: "tv", name: "TV", powerTarget: null, powerFix: null, inputFix: [] })).toBe("Is the TV on the right input?");
  });
});
