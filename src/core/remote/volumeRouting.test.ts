import { nextVolumeTarget, routeKey, volumeTargetCandidates } from "./volumeRouting";
import { Device } from "../types/Device";

const tv: Device = { id: "tv", name: "TV", category: "tv", manufacturer: "LG", driverId: "lg", capabilities: ["powerOn", "volumeUp", "volumeDown", "mute"] };
const bar: Device = { id: "bar", name: "Soundbar", category: "audio", manufacturer: "Yamaha", driverId: "yamaha", capabilities: ["power", "volumeUp", "volumeDown"] };
const avr: Device = { id: "avr", name: "Receiver", category: "audio", manufacturer: "Denon", driverId: "denon", capabilities: ["volumeUp", "volumeDown", "mute"] };
const lamp: Device = { id: "lamp", name: "Lamp", category: "lighting", manufacturer: "Hue", driverId: "hue", capabilities: ["power"] };
const all = [tv, bar, avr, lamp];

test("candidates are the other devices with both volume steps", () => {
  expect(volumeTargetCandidates(tv, all).map((d) => d.id)).toEqual(["bar", "avr"]);
});

test("volume keys follow the lock; other keys stay on the TV", () => {
  expect(routeKey("volumeUp", tv, "bar", all)).toBe("bar");
  expect(routeKey("volumeDown", tv, "bar", all)).toBe("bar");
  expect(routeKey("channelUp", tv, "bar", all)).toBe("tv");
  expect(routeKey("directionalNavigation", tv, "bar", all)).toBe("tv");
});

test("mute stays on the TV when the locked device can't mute", () => {
  expect(routeKey("mute", tv, "bar", all)).toBe("tv");
  expect(routeKey("mute", tv, "avr", all)).toBe("avr");
});

test("no lock, or a lock to a removed device, keeps the TV", () => {
  expect(routeKey("volumeUp", tv, null, all)).toBe("tv");
  expect(routeKey("volumeUp", tv, "gone", all)).toBe("tv");
});

test("cycling goes TV, each candidate, then back to TV", () => {
  const candidates = [bar, avr];
  expect(nextVolumeTarget(null, candidates)).toBe("bar");
  expect(nextVolumeTarget("bar", candidates)).toBe("avr");
  expect(nextVolumeTarget("avr", candidates)).toBeNull();
  expect(nextVolumeTarget("gone", candidates)).toBe("bar");
  expect(nextVolumeTarget(null, [])).toBeNull();
});
