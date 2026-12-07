import { LgWebOsDriver, LG_WEBOS_DRIVER_ID, POWER_ON_SETUP_SETTLE_MS, POWER_ON_VOLUME, powerFromLgState, STANDBY_WAKE_POLL_MS, STANDBY_WAKE_TIMEOUT_MS } from "./LgWebOsDriver";
import { flushMicrotasks, installMockWebSocket, MockWebSocket } from "../../../testUtils/mockWebSocket";
import { Device } from "../../../core/types/Device";
import { loadFamilyCommandCenterConfigSafely } from "../../../discovery/familyCommandCenterConfig";
import { sendWakeOnLan } from "../../../core/network/wakeOnLan";
import { WAKE_BURST_INTERVAL_MS, WAKE_BURST_WINDOW_MS } from "../../shared/wakeBurst";
import { HEARTBEAT_INTERVAL_MS } from "../../shared/connectionHeartbeat";

// ADR-HEARTH-144: reconnect delays carry random jitter; drop it so the exact-delay assertions below stay exact.
// (Pinning Math.random instead makes jest's own source-map quicksort recurse without bound.)
jest.mock("../../shared/backoffJitter", () => ({ withBackoffJitter: (delayMs: number) => delayMs }));

jest.mock("../../../discovery/familyCommandCenterConfig");
jest.mock("../../../core/network/wakeOnLan");
const mockLoadConfig = loadFamilyCommandCenterConfigSafely as jest.MockedFunction<typeof loadFamilyCommandCenterConfigSafely>;
const mockSendWakeOnLan = sendWakeOnLan as jest.MockedFunction<typeof sendWakeOnLan>;

const device: Device = {
  id: "lg-1",
  name: "Bedroom LG",
  category: "tv",
  manufacturer: "LG",
  driverId: LG_WEBOS_DRIVER_ID,
  capabilities: [],
  config: { ipAddress: "192.168.1.70" },
};

/** Drives the mock socket through: open -> register handshake -> paired -> connect()'s own getVolume, getExternalInputList, and listLaunchPoints (ADR-HEARTH-078) reads. */
async function connectDriver(driver: LgWebOsDriver): Promise<void> {
  const connectPromise = driver.connect(device);
  const socket = MockWebSocket.latest();
  socket.simulateOpen();
  await flushMicrotasks();
  const registerSent = JSON.parse(socket.sentMessages[0]);
  socket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "test-key" } });

  await flushMicrotasks(); // let connect()'s internal refreshVolumeState() send its request
  const volumeRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
  socket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 15, mute: false } });

  await flushMicrotasks(); // let refreshVolumeState resolve and refreshInputList send its own request
  const inputListRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
  socket.simulateMessage({
    type: "response",
    id: inputListRequest.id,
    payload: { returnValue: true, devices: [{ id: "HDMI_1", label: "HDMI 1" }, { id: "HDMI_2", label: "HDMI 2" }] },
  });

  await flushMicrotasks(); // let refreshInputList resolve and refreshApps send its own request
  const appsRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
  socket.simulateMessage({
    type: "response",
    id: appsRequest.id,
    payload: { returnValue: true, launchPoints: [{ id: "netflix", title: "Netflix" }] },
  });

  await connectPromise;
}

describe("LgWebOsDriver", () => {
  let driver: LgWebOsDriver;

  beforeEach(() => {
    installMockWebSocket();
    driver = new LgWebOsDriver();
    mockLoadConfig.mockReset(); // defaults to undefined — matches every existing test's "no relay configured" world unless a test opts in
    mockSendWakeOnLan.mockReset().mockResolvedValue(undefined);
    global.fetch = jest.fn();
  });

  afterEach(async () => {
    await driver.disconnect(device); // cancels any Wake-on-LAN reconnect burst (ADR-HEARTH-144) so its timer cannot leak into the next test
  });

  test("declares powerOff, powerOn (via Wake-on-LAN, ADR-HEARTH-102), and inputSelection but not the single-toggle 'power' (honest about what SSAP can/can't do)", () => {
    const caps = driver.getCapabilities();
    expect(caps).toContain("powerOff");
    expect(caps).toContain("powerOn");
    expect(caps).not.toContain("power");
    expect(caps).toContain("inputSelection");
  });

  test("powerOn sends a real Wake-on-LAN packet using the device's saved MAC, with no live connection required", async () => {
    const offDevice: Device = { ...device, config: { ipAddress: "192.168.1.70", hwaddr: "F8:B9:5A:43:7E:3E" } };

    const result = await driver.executeCommand(offDevice, { deviceId: offDevice.id, capability: "powerOn" });

    expect(mockSendWakeOnLan).toHaveBeenCalledWith("F8:B9:5A:43:7E:3E");
    expect(result.success).toBe(true);
    expect(result.state?.lastAction).toBe("powerOn");
  });

  test("powerOn without any known MAC address fails clearly rather than silently no-opping", async () => {
    const offDevice: Device = { ...device, config: { ipAddress: "192.168.1.70" } };
    mockLoadConfig.mockResolvedValue(null); // Family Command Center unconfigured -- findMacByIp can't fall back either

    await expect(driver.executeCommand(offDevice, { deviceId: offDevice.id, capability: "powerOn" })).rejects.toThrow(/no known MAC address/);
    expect(mockSendWakeOnLan).not.toHaveBeenCalled();
  });

  test("connect() pairs and reads back initial volume state and the real input list (real-hardware ask, 2026-09-10: \"there also needs to be an input button\")", async () => {
    await connectDriver(driver);
    const state = await driver.getState(device);
    expect(state.connection).toBe("connected");
    expect(state.values).toMatchObject({ power: "on", volume: 15, muted: false });
    // connectDriver's mock TV responds to getExternalInputList with two real-shaped inputs.
    expect(state.values.inputs).toEqual([
      { id: "HDMI_1", label: "HDMI 1" },
      { id: "HDMI_2", label: "HDMI 2" },
    ]);
  });

  test("filters 'Sling TV' out of the real input list at the source (ADR-HEARTH-060 — a second consumer of state.values.inputs, CreateSceneScreen, was showing it again because the old filter only lived inside UniversalTvRemote.tsx's own render)", async () => {
    const connectPromise = driver.connect(device);
    const socket = MockWebSocket.latest();
    socket.simulateOpen();
    await flushMicrotasks();
    const registerSent = JSON.parse(socket.sentMessages[0]);
    socket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "test-key" } });

    await flushMicrotasks();
    const volumeRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 15, mute: false } });

    await flushMicrotasks();
    const inputListRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({
      type: "response",
      id: inputListRequest.id,
      payload: {
        returnValue: true,
        devices: [
          { id: "HDMI_1", label: "HDMI 1" },
          { id: "SLING", label: "Sling TV" },
          { id: "HDMI_2", label: "HDMI 2" },
        ],
      },
    });

    await flushMicrotasks();
    const appsRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: appsRequest.id, payload: { returnValue: true, launchPoints: [] } });

    await connectPromise;
    const state = await driver.getState(device);
    expect(state.values.inputs).toEqual([
      { id: "HDMI_1", label: "HDMI 1" },
      { id: "HDMI_2", label: "HDMI 2" },
    ]);
  });

  // ADR-HEARTH-218: the remote only lists inputs the TV says are connected, so the driver must keep that flag.
  test("keeps each input's own connected flag from the real input list", async () => {
    const connectPromise = driver.connect(device);
    const socket = MockWebSocket.latest();
    socket.simulateOpen();
    await flushMicrotasks();
    const registerSent = JSON.parse(socket.sentMessages[0]);
    socket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "test-key" } });

    await flushMicrotasks();
    const volumeRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 15, mute: false } });

    await flushMicrotasks();
    const inputListRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({
      type: "response",
      id: inputListRequest.id,
      payload: {
        returnValue: true,
        devices: [
          { id: "HDMI_1", label: "HDMI 1", connected: true },
          { id: "HDMI_2", label: "HDMI 2", connected: false },
          { id: "HDMI_3", label: "HDMI 3" },
        ],
      },
    });

    await flushMicrotasks();
    const appsRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: appsRequest.id, payload: { returnValue: true, launchPoints: [] } });

    await connectPromise;
    const state = await driver.getState(device);
    expect(state.values.inputs).toEqual([
      { id: "HDMI_1", label: "HDMI 1", connected: true },
      { id: "HDMI_2", label: "HDMI 2", connected: false },
      { id: "HDMI_3", label: "HDMI 3" },
    ]);
  });

  test("textEntry calls ssap://com.webos.service.ime/insertText with the whole string in one request (ADR-HEARTH-072)", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "textEntry", args: { text: "user@example.com" } });
    const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(sent.uri).toBe("ssap://com.webos.service.ime/insertText");
    expect(sent.payload).toEqual({ text: "user@example.com", replace: 0 });
    socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });

    await resultPromise;
  });

  // ADR-HEARTH-220: the on-screen keyboard's Delete key.
  test("textEntry with backspace calls ssap://com.webos.service.ime/deleteCharacters for one character", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "textEntry", args: { backspace: true } });
    const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(sent.uri).toBe("ssap://com.webos.service.ime/deleteCharacters");
    expect(sent.payload).toEqual({ count: 1 });
    socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });

    await resultPromise;
  });

  test("a single typed character is sent as its own insertText", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "textEntry", args: { text: "q" } });
    const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(sent.uri).toBe("ssap://com.webos.service.ime/insertText");
    expect(sent.payload).toEqual({ text: "q", replace: 0 });
    socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });

    await resultPromise;
  });

  test("textEntry rejects an empty string without sending anything", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();
    const sentBefore = socket.sentMessages.length;

    await expect(driver.executeCommand(device, { deviceId: device.id, capability: "textEntry", args: { text: "" } })).rejects.toThrow(/non-empty string/);
    expect(socket.sentMessages.length).toBe(sentBefore);
  });

  test("inputSelection calls ssap://tv/switchInput with the chosen input's real id", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "inputSelection", args: { input: "HDMI_2" } });
    const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(sent.uri).toBe("ssap://tv/switchInput");
    expect(sent.payload).toEqual({ inputId: "HDMI_2" });
    socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });

    const result = await resultPromise;
    expect(result.state?.input).toBe("HDMI_2");
  });

  test("a TV that rejects getExternalInputList still finishes connecting, just without a populated input list", async () => {
    const connectPromise = driver.connect(device);
    const socket = MockWebSocket.latest();
    socket.simulateOpen();
    await flushMicrotasks();
    const registerSent = JSON.parse(socket.sentMessages[0]);
    socket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "test-key" } });

    await flushMicrotasks();
    const volumeRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 15, mute: false } });

    await flushMicrotasks();
    const inputListRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "error", id: inputListRequest.id, error: "403 access denied" });

    await flushMicrotasks();
    const appsRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: appsRequest.id, payload: { returnValue: true, launchPoints: [] } });

    await connectPromise;
    const state = await driver.getState(device);
    expect(state.connection).toBe("connected"); // the failure is contained, not fatal to connect()
    expect(state.values.inputs).toBeUndefined();
  });

  test("connect() still finishes if listLaunchPoints itself fails — the app list just stays unset (ADR-HEARTH-078)", async () => {
    const connectPromise = driver.connect(device);
    const socket = MockWebSocket.latest();
    socket.simulateOpen();
    await flushMicrotasks();
    const registerSent = JSON.parse(socket.sentMessages[0]);
    socket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "test-key" } });

    await flushMicrotasks();
    const volumeRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 15, mute: false } });

    await flushMicrotasks();
    const inputListRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: inputListRequest.id, payload: { returnValue: true, devices: [] } });

    await flushMicrotasks();
    const appsRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "error", id: appsRequest.id, error: "403 access denied" });

    await connectPromise;
    const state = await driver.getState(device);
    expect(state.connection).toBe("connected");
    expect(state.values.apps).toBeUndefined();
  });

  test("connect() populates state.values.apps from a real listLaunchPoints response", async () => {
    await connectDriver(driver);
    const state = await driver.getState(device);
    expect(state.values.apps).toEqual([{ id: "netflix", name: "Netflix" }]);
  });

  test("connect() writes the pairing key it receives into device.config, so App.tsx can persist it and skip the on-screen prompt next time (real-hardware ask, 2026-09-10)", async () => {
    await connectDriver(driver); // connectDriver's mock TV responds with client-key: "test-key"
    expect(device.config?.clientKey).toBe("test-key");
  });

  test("executeCommand throws if the device was never connected", async () => {
    await expect(driver.executeCommand(device, { deviceId: device.id, capability: "powerOff" })).rejects.toThrow(/not connected/);
  });

  test("executeCommand joins an already in-flight connect() instead of failing (ADR-HEARTH-228: a button tapped right after waking a TV)", async () => {
    const connectPromise = driver.connect(device);
    // A command lands before connect() has set this.clients — the exact race a d-pad tap right
    // after Power On hits, since the UI's own disabled-gate only clears a beat after this.
    const commandPromise = driver.executeCommand(device, { deviceId: device.id, capability: "powerOff" });

    const socket = MockWebSocket.latest();
    socket.simulateOpen();
    await flushMicrotasks();
    const registerSent = JSON.parse(socket.sentMessages[0]);
    socket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "test-key" } });
    await flushMicrotasks();
    const volumeRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 15, mute: false } });
    await flushMicrotasks();
    const inputListRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: inputListRequest.id, payload: { returnValue: true, devices: [] } });
    await flushMicrotasks();
    const appsRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: appsRequest.id, payload: { returnValue: true, launchPoints: [] } });
    await connectPromise;

    // Now that connect() has set this.clients, the command's own join resolves and it can send.
    await flushMicrotasks();
    const turnOffSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(turnOffSent.uri).toBe("ssap://system/turnOff");
    socket.simulateMessage({ type: "response", id: turnOffSent.id, payload: { returnValue: true } });

    const result = await commandPromise;
    expect(result.success).toBe(true);
  });

  test("executeCommand still fails clearly when no connect() is in flight at all, even after one already finished", async () => {
    await connectDriver(driver);
    await driver.disconnect(device);
    await expect(driver.executeCommand(device, { deviceId: device.id, capability: "powerOff" })).rejects.toThrow(/not connected/);
  });

  test("powerOff sends ssap://system/turnOff and optimistically marks power off", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "powerOff" });
    const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(sent.uri).toBe("ssap://system/turnOff");
    socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });

    const result = await resultPromise;
    expect(result.state?.power).toBe("off");
  });

  // ADR-HEARTH-235: volume is held down for continuous change now, so each step no longer pays a
  // getVolume read-back; the cached level moves by one and the heartbeat corrects any drift.
  test("volumeUp sends ssap://audio/volumeUp once and steps the cached volume by one, with no read-back", async () => {
    await connectDriver(driver); // volume 15
    const socket = MockWebSocket.latest();
    const sentBefore = socket.sentMessages.length;

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "volumeUp" });
    const upSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(upSent.uri).toBe("ssap://audio/volumeUp");
    socket.simulateMessage({ type: "response", id: upSent.id, payload: { returnValue: true } });

    const result = await resultPromise;
    expect(result.state?.volume).toBe(16);
    expect(socket.sentMessages.length).toBe(sentBefore + 1);
  });

  test("volumeDown steps the cached volume down by one and never below 0", async () => {
    await connectDriver(driver); // volume 15
    const socket = MockWebSocket.latest();
    for (let i = 0; i < 17; i++) {
      const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "volumeDown" });
      const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
      expect(sent.uri).toBe("ssap://audio/volumeDown");
      socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });
      await resultPromise;
    }
    expect((await driver.getState(device)).values.volume).toBe(0);
  });

  // ADR-HEARTH-239: YouTube draws its own letter grid, so a search is sent as a launch deep link.
  test("appSearch opens YouTube on a search results deep link", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();
    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "appSearch", args: { service: "youtube", query: " lo-fi beats & rain " } });
    const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(sent.uri).toBe("ssap://system.launcher/launch");
    expect(sent.payload).toEqual({ id: "youtube.leanback.v4", contentId: "https://www.youtube.com/results?search_query=lo-fi+beats+%26+rain" });
    socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });
    const result = await resultPromise;
    expect(result.state?.lastLaunchedAppId).toBe("youtube.leanback.v4");
  });

  test("appSearch refuses an empty query or an app without a search link", async () => {
    await connectDriver(driver);
    await expect(driver.executeCommand(device, { deviceId: device.id, capability: "appSearch", args: { service: "youtube", query: "  " } })).rejects.toThrow(/non-empty/);
    await expect(driver.executeCommand(device, { deviceId: device.id, capability: "appSearch", args: { service: "netflix", query: "x" } })).rejects.toThrow(/only supports YouTube/);
  });

  // ADR-HEARTH-179: setVolume sets an exact, already-known value — unlike volumeUp/volumeDown
  // above, it must NOT pay a second ssap://audio/getVolume round trip to confirm what was just sent.
  test("setVolume sends the exact value and reports it optimistically, with no read-back", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();
    const sentBefore = socket.sentMessages.length;

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "setVolume", args: { volume: 42 } });
    const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(sent.uri).toBe("ssap://audio/setVolume");
    expect(sent.payload).toEqual({ volume: 42 });
    socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });

    const result = await resultPromise;
    expect(result.state?.volume).toBe(42);
    expect(socket.sentMessages.length).toBe(sentBefore + 1); // exactly one request — no verification read-back
  });

  // ADR-HEARTH-179: mute's own pre-toggle getVolume read is load-bearing (setMute takes an
  // explicit boolean), not a verification read-back — no second read is needed after it.
  test("mute reads the current value once to know which way to toggle, sends setMute, and reports optimistically with no second read", async () => {
    await connectDriver(driver); // leaves state.values.volume at 15 (connectDriver's own mock response)
    const socket = MockWebSocket.latest();
    const sentBefore = socket.sentMessages.length;

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "mute" });
    const readSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(readSent.uri).toBe("ssap://audio/getVolume");
    socket.simulateMessage({ type: "response", id: readSent.id, payload: { returnValue: true, volume: 15, mute: false } });

    await Promise.resolve();
    const muteSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(muteSent.uri).toBe("ssap://audio/setMute");
    expect(muteSent.payload).toEqual({ mute: true });
    socket.simulateMessage({ type: "response", id: muteSent.id, payload: { returnValue: true } });

    const result = await resultPromise;
    expect(result.state?.muted).toBe(true);
    expect(result.state?.volume).toBe(15); // carried through from the load-bearing read, not a second call
    expect(socket.sentMessages.length).toBe(sentBefore + 2); // the load-bearing read + setMute — no third, verification call
  });

  test("launchApp('netflix') calls ssap://system.launcher/launch with the real webOS app id (real-hardware research, 2026-09-10)", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "launchApp", args: { service: "netflix" } });
    const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(sent.uri).toBe("ssap://system.launcher/launch");
    expect(sent.payload).toEqual({ id: "netflix" });
    socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });

    await resultPromise;
  });

  test("launchApp with an unsupported service throws without sending anything", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();
    const sentBefore = socket.sentMessages.length;

    await expect(
      driver.executeCommand(device, { deviceId: device.id, capability: "launchApp", args: { service: "disneyPlus" } })
    ).rejects.toThrow(/supported 'service'/);
    expect(socket.sentMessages.length).toBe(sentBefore);
  });

  // ADR-HEARTH-078: launchApp can target any installed app directly by id (e.g. one from
  // state.values.apps — the recent-apps row), not just the four fixed streaming services, and
  // reports lastLaunchedAppId regardless of which arg triggered it (same pattern as Roku's
  // identical extension, ADR-HEARTH-076) so the UI's recent-apps history stays brand-agnostic.
  test("launchApp launches any app by id, not just the four fixed streaming services", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "launchApp", args: { appId: "com.some.app" } });
    const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(sent.uri).toBe("ssap://system.launcher/launch");
    expect(sent.payload).toEqual({ id: "com.some.app" });
    socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });

    const result = await resultPromise;
    expect(result.state?.lastLaunchedAppId).toBe("com.some.app");
  });

  test("launchApp reports lastLaunchedAppId as the real resolved id when launched via 'service'", async () => {
    await connectDriver(driver);
    const socket = MockWebSocket.latest();

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "launchApp", args: { service: "netflix" } });
    const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });

    const result = await resultPromise;
    expect(result.state?.lastLaunchedAppId).toBe("netflix");
  });

  test("launchApp requires either a service or an appId, not neither", async () => {
    await connectDriver(driver);

    await expect(driver.executeCommand(device, { deviceId: device.id, capability: "launchApp" })).rejects.toThrow(/supported 'service' or 'appId'/);
  });

  test("directionalNavigation opens the pointer socket and sends the mapped button", async () => {
    await connectDriver(driver);
    const mainSocket = MockWebSocket.at(0);

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "directionalNavigation", args: { direction: "up" } });
    const getSocketRequest = JSON.parse(mainSocket.sentMessages[mainSocket.sentMessages.length - 1]);
    mainSocket.simulateMessage({ type: "response", id: getSocketRequest.id, payload: { returnValue: true, socketPath: "wss://192.168.1.70:3001/pointer" } });
    await Promise.resolve(); // let getPointerSocket()'s continuation construct the new WebSocket

    const pointerSocket = MockWebSocket.at(1);
    pointerSocket.simulateOpen();

    await resultPromise;
    expect(pointerSocket.sentMessages[0]).toBe("type:button\nname:UP\n\n");
  });

  // ADR-HEARTH-215: real pointer control, over the exact same pointer socket directionalNavigation already uses.
  test("pointerMove opens the pointer socket and sends the dx/dy args", async () => {
    await connectDriver(driver);
    const mainSocket = MockWebSocket.at(0);

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "pointerMove", args: { dx: 5, dy: -3 } });
    const getSocketRequest = JSON.parse(mainSocket.sentMessages[mainSocket.sentMessages.length - 1]);
    mainSocket.simulateMessage({ type: "response", id: getSocketRequest.id, payload: { returnValue: true, socketPath: "wss://192.168.1.70:3001/pointer" } });
    await Promise.resolve();

    const pointerSocket = MockWebSocket.at(1);
    pointerSocket.simulateOpen();

    await resultPromise;
    expect(pointerSocket.sentMessages[0]).toBe("type:move\ndx:5\ndy:-3\ndown:0\n\n");
  });

  test("pointerMove requires numeric dx and dy", async () => {
    await connectDriver(driver);
    await expect(driver.executeCommand(device, { deviceId: device.id, capability: "pointerMove", args: { dx: "5", dy: -3 } })).rejects.toThrow(
      /numeric 'dx' and 'dy'/
    );
    await expect(driver.executeCommand(device, { deviceId: device.id, capability: "pointerMove" })).rejects.toThrow(/numeric 'dx' and 'dy'/);
  });

  test("pointerClick opens the pointer socket and sends a click", async () => {
    await connectDriver(driver);
    const mainSocket = MockWebSocket.at(0);

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "pointerClick" });
    const getSocketRequest = JSON.parse(mainSocket.sentMessages[mainSocket.sentMessages.length - 1]);
    mainSocket.simulateMessage({ type: "response", id: getSocketRequest.id, payload: { returnValue: true, socketPath: "wss://192.168.1.70:3001/pointer" } });
    await Promise.resolve();

    const pointerSocket = MockWebSocket.at(1);
    pointerSocket.simulateOpen();

    await resultPromise;
    expect(pointerSocket.sentMessages[0]).toBe("type:click\n\n");
  });

  test("setChannel sends each digit as a separate button press over the pointer socket, in order", async () => {
    await connectDriver(driver);
    const mainSocket = MockWebSocket.at(0);

    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "setChannel", args: { channel: 142 } });
    const getSocketRequest = JSON.parse(mainSocket.sentMessages[mainSocket.sentMessages.length - 1]);
    mainSocket.simulateMessage({ type: "response", id: getSocketRequest.id, payload: { returnValue: true, socketPath: "wss://192.168.1.70:3001/pointer" } });
    await Promise.resolve();

    const pointerSocket = MockWebSocket.at(1);
    pointerSocket.simulateOpen();

    const result = await resultPromise;
    expect(pointerSocket.sentMessages).toEqual(["type:button\nname:1\n\n", "type:button\nname:4\n\n", "type:button\nname:2\n\n"]);
    expect(result.state?.channel).toBe(142);
  }, 10000);

  // ADR-HEARTH-136: keypad digits are raw remote key presses (Netflix profile PIN etc.), one per tap.
  test("a keypad digit (setChannel with digits) presses just that key and does not claim a channel change", async () => {
    await connectDriver(driver);
    const mainSocket = MockWebSocket.at(0);
    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "setChannel", args: { digits: "0" } });
    const getSocketRequest = JSON.parse(mainSocket.sentMessages[mainSocket.sentMessages.length - 1]);
    mainSocket.simulateMessage({ type: "response", id: getSocketRequest.id, payload: { returnValue: true, socketPath: "wss://192.168.1.70:3001/pointer" } });
    await Promise.resolve();
    const pointerSocket = MockWebSocket.at(1);
    pointerSocket.simulateOpen();
    const result = await resultPromise;
    expect(pointerSocket.sentMessages).toEqual(["type:button\nname:0\n\n"]);
    expect(result.state?.channel).toBeUndefined();
  }, 10000);

  test("textEntry of only digits is sent as remote key presses, not IME insertText (PIN screens have no on-screen keyboard)", async () => {
    await connectDriver(driver);
    const mainSocket = MockWebSocket.at(0);
    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "textEntry", args: { text: "07" } });
    const getSocketRequest = JSON.parse(mainSocket.sentMessages[mainSocket.sentMessages.length - 1]);
    expect(getSocketRequest.uri).not.toContain("ime/insertText");
    mainSocket.simulateMessage({ type: "response", id: getSocketRequest.id, payload: { returnValue: true, socketPath: "wss://192.168.1.70:3001/pointer" } });
    await Promise.resolve();
    const pointerSocket = MockWebSocket.at(1);
    pointerSocket.simulateOpen();
    await resultPromise;
    expect(pointerSocket.sentMessages).toEqual(["type:button\nname:0\n\n", "type:button\nname:7\n\n"]);
  }, 10000);

  test("setChannel rejects a non-numeric channel arg without sending anything", async () => {
    await connectDriver(driver);
    await expect(driver.executeCommand(device, { deviceId: device.id, capability: "setChannel", args: { channel: "12" } })).rejects.toThrow(
      /numeric 'channel'/
    );
  });

  describe("playback state (ADR-HEARTH-051, real-hardware research)", () => {
    test("declares selectPlayPause and opens a live playback-state subscription right after connect", async () => {
      expect(driver.getCapabilities()).toContain("selectPlayPause");
      expect(driver.getCapabilities()).not.toContain("playPause");
      expect(driver.getCapabilities()).not.toContain("select");
      await connectDriver(driver);
      const socket = MockWebSocket.latest();
      const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
      expect(sent.type).toBe("subscribe");
      expect(sent.uri).toBe("ssap://com.webos.media/getForegroundAppInfo");
    });

    test("a pushed playState update populates live playbackState", async () => {
      await connectDriver(driver);
      const socket = MockWebSocket.latest();
      const subscribeSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);

      socket.simulateMessage({
        type: "response",
        id: subscribeSent.id,
        payload: { returnValue: true, foregroundAppInfo: [{ appId: "netflix", playState: "playing" }] },
      });
      await flushMicrotasks();

      expect((await driver.getState(device)).values.playbackState).toBe("playing");
    });

    test("the same subscription id keeps delivering further pushes — a real live subscription, not a one-shot request", async () => {
      await connectDriver(driver);
      const socket = MockWebSocket.latest();
      const subscribeSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);

      socket.simulateMessage({ type: "response", id: subscribeSent.id, payload: { returnValue: true, foregroundAppInfo: [{ playState: "playing" }] } });
      await flushMicrotasks();
      expect((await driver.getState(device)).values.playbackState).toBe("playing");

      socket.simulateMessage({ type: "response", id: subscribeSent.id, payload: { returnValue: true, foregroundAppInfo: [{ playState: "paused" }] } });
      await flushMicrotasks();
      expect((await driver.getState(device)).values.playbackState).toBe("paused");
    });

    test("an unrecognized/transitional playState (e.g. 'starting') and no foreground media both collapse to 'stopped'", async () => {
      await connectDriver(driver);
      const socket = MockWebSocket.latest();
      const subscribeSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);

      socket.simulateMessage({ type: "response", id: subscribeSent.id, payload: { returnValue: true, foregroundAppInfo: [{ playState: "starting" }] } });
      await flushMicrotasks();
      expect((await driver.getState(device)).values.playbackState).toBe("stopped");

      socket.simulateMessage({ type: "response", id: subscribeSent.id, payload: { returnValue: true, foregroundAppInfo: [] } });
      await flushMicrotasks();
      expect((await driver.getState(device)).values.playbackState).toBe("stopped");
    });

    test("connect() still succeeds even when this firmware rejects the subscription outright (real, documented gap on some older webOS versions)", async () => {
      await connectDriver(driver);
      const socket = MockWebSocket.latest();
      const subscribeSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);

      socket.simulateMessage({ type: "error", id: subscribeSent.id, error: "404 not found" });

      const state = await driver.getState(device);
      expect(state.connection).toBe("connected"); // the subscription failing is contained, not fatal
      expect(state.values.playbackState).toBeUndefined();
    });

  });

  describe("selectPlayPause no longer guesses playbackState from command history (real-hardware finding, 2026-09-20, ADR-HEARTH-117)", () => {
    /**
     * Completes a selectPlayPause/home button press. `getPointerSocket()` caches and reuses an
     * already-open pointer socket, so only the *first* press in a test actually sends a fresh
     * getPointerInputSocket request on the main socket — later presses go straight to the cached
     * pointer socket with no new main-socket message at all.
     */
    async function pressButton(capability: "selectPlayPause" | "home") {
      const mainSocket = MockWebSocket.at(0);
      const mainMessagesBefore = mainSocket.sentMessages.length;
      const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability });
      await flushMicrotasks();
      if (mainSocket.sentMessages.length > mainMessagesBefore) {
        const getSocketRequest = JSON.parse(mainSocket.sentMessages[mainSocket.sentMessages.length - 1]);
        mainSocket.simulateMessage({ type: "response", id: getSocketRequest.id, payload: { returnValue: true, socketPath: "wss://192.168.1.70:3001/pointer" } });
        await flushMicrotasks();
        MockWebSocket.latest().simulateOpen();
      }
      return resultPromise;
    }

    test("selectPlayPause never touches playbackState, no matter how many times it's pressed", async () => {
      await connectDriver(driver);
      const first = await pressButton("selectPlayPause");
      expect(first.state?.playbackState).toBeUndefined();
      expect(first.state?.lastAction).toBe("select");

      const second = await pressButton("selectPlayPause");
      expect(second.state?.playbackState).toBeUndefined();

      const third = await pressButton("selectPlayPause");
      expect(third.state?.playbackState).toBeUndefined();
    });

    // Sean, live (2026-09-20): "it just rotates between select, play, and pause and is
    // nonsensical" — the old press-count heuristic flipped playbackState on every press past the
    // second regardless of what that press actually did (could just as easily be more menu
    // navigation, e.g. picking an episode, not a real toggle). This test only exists to guard
    // against that specific regression coming back.
    test("does not flip playbackState between playing/paused after launching a streaming app and pressing repeatedly (the reported regression)", async () => {
      await connectDriver(driver);
      const socket = MockWebSocket.latest();
      const launchPromise = driver.executeCommand(device, { deviceId: device.id, capability: "launchApp", args: { service: "netflix" } });
      const launchSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
      socket.simulateMessage({ type: "response", id: launchSent.id, payload: { returnValue: true } });
      await launchPromise;

      for (let i = 0; i < 4; i++) {
        const result = await pressButton("selectPlayPause");
        expect(result.state?.playbackState).toBe("stopped"); // set by launchApp itself, never overwritten by a press
        expect(result.state?.lastAction).toBe("select");
      }
    });

    test("launchApp lands on the app's own browse screen — playbackState is 'stopped', not a guess", async () => {
      await connectDriver(driver);
      const socket = MockWebSocket.latest();
      const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "launchApp", args: { service: "netflix" } });
      const sent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
      socket.simulateMessage({ type: "response", id: sent.id, payload: { returnValue: true } });
      const result = await resultPromise;
      expect(result.state?.playbackState).toBe("stopped");
    });

    test("home sets playbackState to 'stopped', an honest claim independent of any selectPlayPause press history", async () => {
      await connectDriver(driver);
      const homeResult = await pressButton("home");
      expect(homeResult.state?.playbackState).toBe("stopped");
    });

    test("inputSelection (e.g. switching to HDMI) sets playbackState to 'stopped' the same way home does", async () => {
      await connectDriver(driver);
      const socket = MockWebSocket.latest();
      const inputPromise = driver.executeCommand(device, { deviceId: device.id, capability: "inputSelection", args: { input: "HDMI_1" } });
      const inputSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
      socket.simulateMessage({ type: "response", id: inputSent.id, payload: { returnValue: true } });
      const inputResult = await inputPromise;
      expect(inputResult.state?.playbackState).toBe("stopped");
    });
  });

  describe("selectPlayPause's icon reflects only the real, pushed playbackState subscription (ADR-HEARTH-117)", () => {
    test("a real pushed 'playing' state survives a selectPlayPause press unchanged (this driver never overwrites it)", async () => {
      await connectDriver(driver);
      const socket = MockWebSocket.latest();
      const subscribeSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
      socket.simulateMessage({ type: "response", id: subscribeSent.id, payload: { returnValue: true, foregroundAppInfo: [{ playState: "playing" }] } });
      await flushMicrotasks();
      expect((await driver.getState(device)).values.playbackState).toBe("playing");

      const mainSocket = MockWebSocket.at(0);
      const mainMessagesBefore = mainSocket.sentMessages.length;
      const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability: "selectPlayPause" });
      await flushMicrotasks();
      if (mainSocket.sentMessages.length > mainMessagesBefore) {
        const getSocketRequest = JSON.parse(mainSocket.sentMessages[mainSocket.sentMessages.length - 1]);
        mainSocket.simulateMessage({ type: "response", id: getSocketRequest.id, payload: { returnValue: true, socketPath: "wss://192.168.1.70:3001/pointer" } });
        await flushMicrotasks();
        MockWebSocket.latest().simulateOpen();
      }
      const result = await resultPromise;

      expect(result.state?.playbackState).toBe("playing"); // untouched by the press itself
      expect(result.state?.lastAction).toBe("select");
    });
  });

  test("auto-reconnects after an unexpected disconnect, without any caller action (Sean's 'should never lose connection' ask, 2026-09-09)", async () => {
    await connectDriver(driver);
    expect((await driver.getState(device)).connection).toBe("connected");

    // Simulate the transport dropping on its own — not driver.disconnect(), which is the
    // deliberate path and must NOT trigger a reconnect.
    MockWebSocket.latest().close();
    expect((await driver.getState(device)).connection).toBe("disconnected");

    // The driver's own backoff timer (RECONNECT_BASE_DELAY_MS = 2000ms) fires connect() again
    // on its own — drive that second connection through the same handshake, unprompted by the
    // test itself, proving this really is automatic.
    await new Promise((resolve) => setTimeout(resolve, 2100));
    const secondSocket = MockWebSocket.latest();
    secondSocket.simulateOpen();
    await flushMicrotasks();
    const registerSent = JSON.parse(secondSocket.sentMessages[0]);
    secondSocket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "test-key-2" } });
    await flushMicrotasks();
    const volumeRequest = JSON.parse(secondSocket.sentMessages[secondSocket.sentMessages.length - 1]);
    secondSocket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 15, mute: false } });
    await flushMicrotasks();
    const inputListRequest = JSON.parse(secondSocket.sentMessages[secondSocket.sentMessages.length - 1]);
    secondSocket.simulateMessage({ type: "response", id: inputListRequest.id, payload: { returnValue: true, devices: [{ id: "HDMI_1", label: "HDMI 1" }] } });
    await flushMicrotasks();

    expect((await driver.getState(device)).connection).toBe("connected");
  }, 10000);

  test("a connect() that fails outright — not just a post-connection drop — still gets auto-retried in the background (Sean, twice: 'it needs to never ever again disconnect')", async () => {
    // Nothing has ever connected yet — the very first attempt fails (e.g. the TV rejecting a
    // stale client-key and timing out, or any other connect()-time failure).
    const firstAttempt = driver.connect(device);
    MockWebSocket.latest().simulateError();
    await expect(firstAttempt).rejects.toThrow();
    expect((await driver.getState(device)).connection).not.toBe("connected");

    // No caller does anything else — the driver's own backoff timer (RECONNECT_BASE_DELAY_MS =
    // 2000ms) should fire connect() again on its own, exactly like a post-connection drop does.
    await new Promise((resolve) => setTimeout(resolve, 2100));
    const secondSocket = MockWebSocket.latest();
    expect(secondSocket).not.toBe(undefined);
    secondSocket.simulateOpen();
    await flushMicrotasks();
    const registerSent = JSON.parse(secondSocket.sentMessages[0]);
    secondSocket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "test-key-3" } });
    await flushMicrotasks();
    const volumeRequest = JSON.parse(secondSocket.sentMessages[secondSocket.sentMessages.length - 1]);
    secondSocket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 10, mute: false } });
    await flushMicrotasks();
    const inputListRequest = JSON.parse(secondSocket.sentMessages[secondSocket.sentMessages.length - 1]);
    secondSocket.simulateMessage({ type: "response", id: inputListRequest.id, payload: { returnValue: true, devices: [] } });
    await flushMicrotasks();

    expect((await driver.getState(device)).connection).toBe("connected");
  }, 10000);

  describe("re-discovery after a network change (real-hardware finding, 2026-09-10, Sean: \"no matter what the device wifi is on\")", () => {
    const deviceWithMac: Device = { ...device, config: { ipAddress: "10.20.30.40", hwaddr: "AA:BB:CC:DD:EE:FF" } };

    test("re-locates the device by MAC through Family Command Center and connects at its new address", async () => {
      mockLoadConfig.mockResolvedValue({ baseUrl: "http://192.168.1.172:3210", token: "fcc-token" });
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ devices: [{ hwaddr: "AA:BB:CC:DD:EE:FF", ip: "192.168.1.218" }] }),
      });

      const connectPromise = driver.connect(deviceWithMac);

      // Old address fails both directly and via relay — the exact sequence that produces
      // LgUnreachableError (both legs of openSocketWithRelayFallback exhausted).
      const directSocket = MockWebSocket.latest();
      expect(directSocket.url).toBe("wss://10.20.30.40:3001");
      directSocket.simulateError();
      await flushMicrotasks();
      const relaySocket = MockWebSocket.latest();
      expect(relaySocket).not.toBe(directSocket);
      relaySocket.simulateError();
      // The recovery path chains several more microtask hops than a plain handshake (catching
      // LgUnreachableError, then awaiting the mocked fetch() *and* its own .json() call before a
      // new socket is even created) — the default flushMicrotasks() ticks aren't enough to settle
      // all of that before the next assertion.
      await flushMicrotasks(20);

      // The driver looks itself up by MAC (mocked fetch above) and retries at the new address.
      const retrySocket = MockWebSocket.latest();
      expect(retrySocket.url).toBe("wss://192.168.1.218:3001");
      retrySocket.simulateOpen();
      await flushMicrotasks();
      const registerSent = JSON.parse(retrySocket.sentMessages[0]);
      retrySocket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "rediscovered-key" } });
      await flushMicrotasks();
      const volumeRequest = JSON.parse(retrySocket.sentMessages[retrySocket.sentMessages.length - 1]);
      retrySocket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 20, mute: false } });
      await flushMicrotasks();
      const inputListRequest = JSON.parse(retrySocket.sentMessages[retrySocket.sentMessages.length - 1]);
      retrySocket.simulateMessage({ type: "response", id: inputListRequest.id, payload: { returnValue: true, devices: [] } });
      await flushMicrotasks();
      const appsRequest = JSON.parse(retrySocket.sentMessages[retrySocket.sentMessages.length - 1]);
      retrySocket.simulateMessage({ type: "response", id: appsRequest.id, payload: { returnValue: true, launchPoints: [] } });
      await flushMicrotasks();

      await connectPromise;
      expect((await driver.getState(deviceWithMac)).connection).toBe("connected");
      expect(deviceWithMac.config?.ipAddress).toBe("192.168.1.218"); // updated in place, same as a fresh client-key
    });

    // Real-hardware finding (2026-09-10), live during a "reconnect still isn't working" report:
    // this recovery originally only fired on LgUnreachableError (socket never opens). Live logs
    // showed the actual failure at the stale IP was a normal pairing-timeout — the socket opened
    // fine (something else now answers at that address after DHCP handed it out again once the
    // TV left) but never completed the SSAP register handshake. That was invisible to the old
    // instanceof check, so the driver just retried the same wrong IP forever. Uses its own device
    // object rather than `deviceWithMac` above, which the first test in this describe already
    // mutates in place to "192.168.1.218" — reusing it here would start from the wrong premise.
    test("re-discovery ALSO triggers on a pairing-timeout failure at the stale address, not just an outright-unreachable one", async () => {
      jest.useFakeTimers();
      try {
        const deviceAtStaleIp: Device = { ...device, config: { ipAddress: "10.20.30.40", hwaddr: "AA:BB:CC:DD:EE:FF" } };
        mockLoadConfig.mockResolvedValue({ baseUrl: "http://192.168.1.172:3210", token: "fcc-token" });
        (global.fetch as jest.Mock).mockResolvedValueOnce({
          ok: true,
          json: async () => ({ devices: [{ hwaddr: "AA:BB:CC:DD:EE:FF", ip: "192.168.1.218" }] }),
        });

        const connectPromise = driver.connect(deviceAtStaleIp);

        const staleSocket = MockWebSocket.latest();
        expect(staleSocket.url).toBe("wss://10.20.30.40:3001");
        staleSocket.simulateOpen(); // opens fine — something else answers, not the TV
        await flushMicrotasks();
        jest.advanceTimersByTime(30000); // register never arrives — pairing-timeout, not LgUnreachableError
        await flushMicrotasks(20);

        const retrySocket = MockWebSocket.latest();
        expect(retrySocket.url).toBe("wss://192.168.1.218:3001");
        retrySocket.simulateOpen();
        await flushMicrotasks();
        const registerSent = JSON.parse(retrySocket.sentMessages[0]);
        retrySocket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "rediscovered-key-2" } });
        await flushMicrotasks();
        const volumeRequest = JSON.parse(retrySocket.sentMessages[retrySocket.sentMessages.length - 1]);
        retrySocket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 5, mute: false } });
        await flushMicrotasks();
        const inputListRequest = JSON.parse(retrySocket.sentMessages[retrySocket.sentMessages.length - 1]);
        retrySocket.simulateMessage({ type: "response", id: inputListRequest.id, payload: { returnValue: true, devices: [] } });
        await flushMicrotasks();
        const appsRequest = JSON.parse(retrySocket.sentMessages[retrySocket.sentMessages.length - 1]);
        retrySocket.simulateMessage({ type: "response", id: appsRequest.id, payload: { returnValue: true, launchPoints: [] } });
        await flushMicrotasks();

        await connectPromise;
        expect((await driver.getState(deviceAtStaleIp)).connection).toBe("connected");
        expect(deviceAtStaleIp.config?.ipAddress).toBe("192.168.1.218");
      } finally {
        jest.useRealTimers();
      }
    });

    test("a device with no saved hwaddr and no Family Command Center configured just fails normally — nothing to look up", async () => {
      const manualDevice: Device = { ...device, config: { ipAddress: "10.20.30.40" } }; // no hwaddr

      const connectPromise = driver.connect(manualDevice);
      MockWebSocket.latest().simulateError();
      await flushMicrotasks();

      await expect(connectPromise).rejects.toThrow();
      expect(global.fetch).not.toHaveBeenCalled(); // FCC isn't configured (mockLoadConfig defaults unconfigured) — nothing to call

      // The failed connect() schedules a real background retry timer (by design, this session's
      // own fix) — cancel it before the test ends so it can't fire during a later, unrelated test
      // and corrupt its MockWebSocket state, the same reason other tests in this file explicitly
      // disconnect() when a scheduled reconnect isn't the thing under test.
      await driver.disconnect(manualDevice);
    });

    // Real-hardware finding (2026-09-10): the actual device stuck in Sean's live "reconnect still
    // isn't working" report had no hwaddr at all (discovered before ADR-HEARTH-017 started saving
    // one) — findCurrentIpByMac could never help it no matter how many failure types it reacted
    // to. This is the fallback that actually fixes that exact device: matching on the name
    // discovery already gave it (set from the Center's own reported hostname).
    test("a device with no saved hwaddr falls back to a name-based lookup and re-locates itself", async () => {
      const deviceWithNoMac: Device = { ...device, name: "LGwebOSTV.lan", config: { ipAddress: "10.20.30.40" } };
      mockLoadConfig.mockResolvedValue({ baseUrl: "http://192.168.1.172:3210", token: "fcc-token" });
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ devices: [{ hwaddr: "11:22:33:44:55:66", ip: "192.168.1.218", name: "LGwebOSTV.lan" }] }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ devices: [{ hwaddr: "11:22:33:44:55:66", ip: "192.168.1.218", name: "LGwebOSTV.lan" }] }),
        });

      const connectPromise = driver.connect(deviceWithNoMac);
      const directSocket = MockWebSocket.latest();
      directSocket.simulateError();
      await flushMicrotasks();
      const relaySocket = MockWebSocket.latest();
      relaySocket.simulateError();
      await flushMicrotasks(60);

      const retrySocket = MockWebSocket.latest();
      expect(retrySocket.url).toBe("wss://192.168.1.218:3001");
      retrySocket.simulateOpen();
      await flushMicrotasks();
      const registerSent = JSON.parse(retrySocket.sentMessages[0]);
      retrySocket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "name-matched-key" } });
      await flushMicrotasks();
      const volumeRequest = JSON.parse(retrySocket.sentMessages[retrySocket.sentMessages.length - 1]);
      retrySocket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 8, mute: false } });
      await flushMicrotasks();
      const inputListRequest = JSON.parse(retrySocket.sentMessages[retrySocket.sentMessages.length - 1]);
      retrySocket.simulateMessage({ type: "response", id: inputListRequest.id, payload: { returnValue: true, devices: [] } });
      await flushMicrotasks();
      const appsRequest = JSON.parse(retrySocket.sentMessages[retrySocket.sentMessages.length - 1]);
      retrySocket.simulateMessage({ type: "response", id: appsRequest.id, payload: { returnValue: true, launchPoints: [] } });
      await flushMicrotasks();

      await connectPromise;
      expect((await driver.getState(deviceWithNoMac)).connection).toBe("connected");
      expect(deviceWithNoMac.config?.ipAddress).toBe("192.168.1.218");
      // Backfilled going forward — the next stale-IP case for this device uses the faster MAC lookup.
      expect(deviceWithNoMac.config?.hwaddr).toBe("11:22:33:44:55:66");
    });
  });

  test("disconnect() does not trigger a reconnect (deliberate close, not a drop)", async () => {
    await connectDriver(driver);
    await driver.disconnect(device);

    // If a reconnect were (wrongly) scheduled, waiting past its delay and checking for a new
    // socket attempt proves it didn't happen.
    const socketCountBefore = MockWebSocket.instances.length;
    await new Promise((resolve) => setTimeout(resolve, 2100));
    expect(MockWebSocket.instances.length).toBe(socketCountBefore);
    expect((await driver.getState(device)).connection).toBe("disconnected");
  }, 10000);

  test("a stale in-flight reconnect attempt can't resurrect state after disconnect() runs mid-retry (real-hardware finding, 2026-09-09)", async () => {
    await connectDriver(driver);

    // Drop the connection — schedules an auto-reconnect (RECONNECT_BASE_DELAY_MS = 2000ms).
    MockWebSocket.latest().close();
    await new Promise((resolve) => setTimeout(resolve, 2100));

    // The scheduled reconnect's connect() has now started and opened a new socket, but its
    // handshake hasn't completed yet — this is the exact in-flight window the finding describes.
    const staleSocket = MockWebSocket.latest();
    expect(staleSocket.sentMessages).toHaveLength(0); // register not sent until socket opens

    // The user removes the device while that attempt is still awaiting its handshake.
    await driver.disconnect(device);
    expect((await driver.getState(device)).connection).toBe("disconnected");

    // Now let the stale attempt's handshake actually succeed — it must not be able to write
    // "connected" state or register a client for a device that's since been disconnected.
    staleSocket.simulateOpen();
    await flushMicrotasks();
    const registerSent = JSON.parse(staleSocket.sentMessages[0]);
    staleSocket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "stale-key" } });
    await flushMicrotasks();

    expect((await driver.getState(device)).connection).toBe("disconnected");
    // Sending a command must still fail with "not connected" — the stale attempt's client was
    // never registered into the driver's live client map.
    await expect(driver.executeCommand(device, { deviceId: device.id, capability: "powerOff" })).rejects.toThrow(/not connected/);
  }, 10000);

  test("two concurrent connect() calls for the same device share one socket instead of opening a second (real-hardware finding, 2026-09-09)", async () => {
    // Confirmed live via Family Command Center's relay logs: the real TV's SSAP socket doesn't
    // reject a second simultaneous connection attempt, it just hangs until timeout — this is
    // exactly what happens when App.tsx's several independent reconnect triggers (startup,
    // AppState foreground resume, opening the remote screen) land close together.
    const firstConnect = driver.connect(device);
    const secondConnect = driver.connect(device); // fired before the first has any chance to resolve

    expect(MockWebSocket.instances).toHaveLength(1); // not 2 — the second call didn't open its own socket

    const socket = MockWebSocket.latest();
    socket.simulateOpen();
    await flushMicrotasks();
    const registerSent = JSON.parse(socket.sentMessages[0]);
    socket.simulateMessage({ type: "registered", id: registerSent.id, payload: { "client-key": "test-key" } });
    await flushMicrotasks();
    const volumeRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: volumeRequest.id, payload: { returnValue: true, volume: 15, mute: false } });

    await flushMicrotasks();
    const inputListRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: inputListRequest.id, payload: { returnValue: true, devices: [{ id: "HDMI_1", label: "HDMI 1" }] } });

    await flushMicrotasks();
    const appsRequest = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: appsRequest.id, payload: { returnValue: true, launchPoints: [] } });

    await Promise.all([firstConnect, secondConnect]); // both resolve successfully off the one real attempt
    expect((await driver.getState(device)).connection).toBe("connected");
    expect(MockWebSocket.instances).toHaveLength(1);
  });
});

// ADR-HEARTH-132: a socket that dies without a clean close never fires onclose, so the driver used to
// keep saying "connected" until a button press hung. A heartbeat now notices and reconnects.
describe("LgWebOsDriver heartbeat", () => {
  test("a connection that stops answering is declared disconnected without any socket close event", async () => {
    jest.useFakeTimers();
    installMockWebSocket();
    global.fetch = jest.fn();
    mockLoadConfig.mockReset();
    const driver = new LgWebOsDriver();
    try {
      await connectDriver(driver);
      expect((await driver.getState(device)).connection).toBe("connected");

      await jest.advanceTimersByTimeAsync(60000); // two unanswered heartbeat probes

      expect((await driver.getState(device)).connection).toBe("disconnected");
    } finally {
      await driver.disconnect(device);
      jest.useRealTimers();
    }
  });

  // ADR-HEARTH-179: setVolume/mute now report optimistically instead of reading back — this proves
  // the heartbeat's own already-running getVolume probe (not a dedicated new call) is the periodic
  // correction that catches any resulting drift, e.g. someone using the TV's physical remote.
  test("the heartbeat's own liveness probe opportunistically corrects volume/mute drift, not just liveness", async () => {
    jest.useFakeTimers();
    installMockWebSocket();
    global.fetch = jest.fn();
    mockLoadConfig.mockReset();
    const driver = new LgWebOsDriver();
    try {
      await connectDriver(driver); // leaves state.values.volume at 15 (connectDriver's own mock response)
      const socket = MockWebSocket.latest();

      await jest.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
      const probeSent = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
      expect(probeSent.uri).toBe("ssap://audio/getVolume");
      // The physical remote changed the volume outside the app between commands — the heartbeat's
      // own probe response is the only thing that will ever notice, since no command triggered it.
      socket.simulateMessage({ type: "response", id: probeSent.id, payload: { returnValue: true, volume: 30, mute: true } });
      await flushMicrotasks();

      const state = await driver.getState(device);
      expect(state.values.volume).toBe(30);
      expect(state.values.muted).toBe(true);
    } finally {
      await driver.disconnect(device);
      jest.useRealTimers();
    }
  });
});

// ADR-HEARTH-138: returning to the app must not tear down a TV connection that is still healthy.
describe("LgWebOsDriver isConnectionAlive", () => {
  test("is false when there is no connection at all", async () => {
    installMockWebSocket();
    expect(await new LgWebOsDriver().isConnectionAlive(device)).toBe(false);
  });

  test("is true when the live socket answers, and false when it goes unanswered", async () => {
    jest.useFakeTimers();
    installMockWebSocket();
    global.fetch = jest.fn();
    mockLoadConfig.mockReset();
    const driver = new LgWebOsDriver();
    try {
      await connectDriver(driver);
      const socket = MockWebSocket.at(0);

      const alive = driver.isConnectionAlive(device);
      const request = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
      socket.simulateMessage({ type: "response", id: request.id, payload: { returnValue: true, volume: 9, mute: false } });
      expect(await alive).toBe(true);

      const dead = driver.isConnectionAlive(device);
      await jest.advanceTimersByTimeAsync(3500);
      expect(await dead).toBe(false);
    } finally {
      await driver.disconnect(device);
      jest.useRealTimers();
    }
  });
});

// ADR-HEARTH-139: press-and-hold on the center button sends explicit Pause / Play.
describe("LgWebOsDriver explicit transport keys", () => {
  test.each(["play", "pause", "rewind", "fastForward"] as const)("%s sends the real media.controls request", async (capability) => {
    installMockWebSocket();
    global.fetch = jest.fn();
    mockLoadConfig.mockReset();
    const driver = new LgWebOsDriver();
    await connectDriver(driver);
    const socket = MockWebSocket.at(0);
    const resultPromise = driver.executeCommand(device, { deviceId: device.id, capability });
    const request = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(request.uri).toBe(`ssap://media.controls/${capability}`);
    socket.simulateMessage({ type: "response", id: request.id, payload: { returnValue: true } });
    expect((await resultPromise).success).toBe(true);
    await driver.disconnect(device);
  });

  test("the driver declares all four", () => {
    expect(new LgWebOsDriver().getCapabilities()).toEqual(expect.arrayContaining(["play", "pause", "rewind", "fastForward"]));
  });
});

// ADR-HEARTH-144: after a Wake-on-LAN packet the driver retries connecting on a fast fixed cadence
// instead of waiting out the slow backoff, so the remote is usable within seconds of the TV booting.
describe("LgWebOsDriver reconnect burst after Wake-on-LAN", () => {
  const offDevice: Device = { ...device, config: { ipAddress: "192.168.1.70", hwaddr: "F8:B9:5A:43:7E:3E" } };
  const powerOn = { deviceId: offDevice.id, capability: "powerOn" as const };
  const burstAttempts = WAKE_BURST_WINDOW_MS / WAKE_BURST_INTERVAL_MS;

  async function failLatestAttempt(): Promise<void> {
    MockWebSocket.latest().simulateError();
    await jest.advanceTimersByTimeAsync(0);
  }

  async function answerLatestAttempt(): Promise<void> {
    const socket = MockWebSocket.latest();
    socket.simulateOpen();
    await flushMicrotasks();
    const register = JSON.parse(socket.sentMessages[0]);
    socket.simulateMessage({ type: "registered", id: register.id, payload: { "client-key": "wake-key" } });
    await flushMicrotasks();
    const replies = [{ returnValue: true, volume: 7, mute: false }, { returnValue: true, devices: [] }, { returnValue: true, launchPoints: [] }];
    for (const payload of replies) {
      const request = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
      socket.simulateMessage({ type: "response", id: request.id, payload });
      await flushMicrotasks();
    }
  }

  let driver: LgWebOsDriver;

  beforeEach(() => {
    jest.useFakeTimers();
    installMockWebSocket();
    global.fetch = jest.fn();
    mockLoadConfig.mockReset();
    mockSendWakeOnLan.mockReset().mockResolvedValue(undefined);
    driver = new LgWebOsDriver();
  });

  afterEach(async () => {
    await driver.disconnect(offDevice);
    jest.useRealTimers();
  });

  test("connects on the third fast attempt once the TV answers, then stops retrying", async () => {
    await driver.executeCommand(offDevice, powerOn);
    expect((await driver.getState(offDevice)).connection).toBe("disconnected");
    expect((await driver.getState(offDevice)).values.waking).toBe(true);

    await jest.advanceTimersByTimeAsync(WAKE_BURST_INTERVAL_MS);
    await failLatestAttempt();
    await jest.advanceTimersByTimeAsync(WAKE_BURST_INTERVAL_MS);
    await failLatestAttempt();
    expect((await driver.getState(offDevice)).connection).toBe("disconnected");

    await jest.advanceTimersByTimeAsync(WAKE_BURST_INTERVAL_MS);
    await answerLatestAttempt();
    expect((await driver.getState(offDevice)).connection).toBe("connected");
    expect((await driver.getState(offDevice)).values.waking).toBe(false);

    const socketsWhenConnected = MockWebSocket.instances.length;
    expect(socketsWhenConnected).toBe(3);
    await jest.advanceTimersByTimeAsync(WAKE_BURST_INTERVAL_MS * 3); // stays under the 20s heartbeat, which this test never answers
    expect(MockWebSocket.instances.length).toBe(socketsWhenConnected);
  });

  test("a TV that never answers ends the burst after the window and falls back to slow backoff, not a fast loop", async () => {
    await driver.executeCommand(offDevice, powerOn);
    for (let attempt = 0; attempt < burstAttempts; attempt += 1) {
      await jest.advanceTimersByTimeAsync(WAKE_BURST_INTERVAL_MS);
      await failLatestAttempt();
    }
    expect(MockWebSocket.instances.length).toBe(burstAttempts);
    expect((await driver.getState(offDevice)).connection).toBe("disconnected");
    expect((await driver.getState(offDevice)).values.waking).toBe(false);

    // The normal backoff (2s first step) owns retrying now: nothing in the first second, one attempt after it.
    await jest.advanceTimersByTimeAsync(1000);
    expect(MockWebSocket.instances.length).toBe(burstAttempts);
    await jest.advanceTimersByTimeAsync(1500);
    expect(MockWebSocket.instances.length).toBe(burstAttempts + 1);
  });

  // ADR-HEARTH-235: after Hearth's own Power On, the TV is sent to its Home screen (not the last
  // input, which can be a no-signal tuner showing snow) and its volume is set to 10.
  test("after Power On connects, sets the volume to 10 and opens the webOS Home app", async () => {
    await driver.executeCommand(offDevice, powerOn);
    await jest.advanceTimersByTimeAsync(WAKE_BURST_INTERVAL_MS);
    await answerLatestAttempt();
    const socket = MockWebSocket.latest();
    expect((await driver.getState(offDevice)).connection).toBe("connected");

    await jest.advanceTimersByTimeAsync(POWER_ON_SETUP_SETTLE_MS);
    const volume = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(volume.uri).toBe("ssap://audio/setVolume");
    expect(volume.payload).toEqual({ volume: 10 });
    expect(POWER_ON_VOLUME).toBe(10);
    socket.simulateMessage({ type: "response", id: volume.id, payload: { returnValue: true } });
    await flushMicrotasks();
    expect((await driver.getState(offDevice)).values.volume).toBe(10);

    const launch = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(launch.uri).toBe("ssap://system.launcher/launch");
    expect(launch.payload).toEqual({ id: "com.webos.app.home" });
    socket.simulateMessage({ type: "response", id: launch.id, payload: { returnValue: true } });
    await flushMicrotasks();
    expect((await driver.getState(offDevice)).values.lastAction).toBe("home");
  });

  test("falls back to the HOME key when the Home app launch is refused (older webOS)", async () => {
    await driver.executeCommand(offDevice, powerOn);
    await jest.advanceTimersByTimeAsync(WAKE_BURST_INTERVAL_MS);
    await answerLatestAttempt();
    const socket = MockWebSocket.latest();
    await jest.advanceTimersByTimeAsync(POWER_ON_SETUP_SETTLE_MS);
    const volume = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    socket.simulateMessage({ type: "response", id: volume.id, payload: { returnValue: true } });
    await flushMicrotasks();
    const launch = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(launch.uri).toBe("ssap://system.launcher/launch");
    socket.simulateMessage({ type: "error", id: launch.id, error: "404 no such app" });
    await jest.advanceTimersByTimeAsync(0);
    const last = JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
    expect(last.uri).toBe("ssap://com.webos.service.networkinput/getPointerInputSocket");
  });

  // ADR-HEARTH-241: Quick Start+ standby keeps the socket up, so Wake-on-LAN wakes the TV with no reconnect at all.
  async function connectOff(): Promise<MockWebSocket> {
    const connectPromise = driver.connect(offDevice).catch(() => undefined);
    await answerLatestAttempt();
    await connectPromise;
    return MockWebSocket.latest();
  }

  function lastSent(socket: MockWebSocket): { id: string; uri: string; payload?: unknown } {
    return JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
  }

  async function reply(socket: MockWebSocket, payload: Record<string, unknown>): Promise<void> {
    socket.simulateMessage({ type: "response", id: lastSent(socket).id, payload: { returnValue: true, ...payload } });
    await flushMicrotasks();
  }

  test("Power On from standby with the socket still up waits for the TV to wake, then sets volume 10 and Home", async () => {
    const socket = await connectOff();
    const command = driver.executeCommand(offDevice, powerOn);
    await flushMicrotasks();
    expect(lastSent(socket).uri).toBe("ssap://com.webos.service.tvpower/power/getPowerState");
    await reply(socket, { state: "Active Standby" });
    await command;
    expect(mockSendWakeOnLan).toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(STANDBY_WAKE_POLL_MS);
    expect(lastSent(socket).uri).toBe("ssap://com.webos.service.tvpower/power/getPowerState");
    await reply(socket, { state: "Active Standby" }); // still waking
    await jest.advanceTimersByTimeAsync(STANDBY_WAKE_POLL_MS);
    await reply(socket, { state: "Active" });

    await jest.advanceTimersByTimeAsync(POWER_ON_SETUP_SETTLE_MS);
    expect(lastSent(socket)).toMatchObject({ uri: "ssap://audio/setVolume", payload: { volume: 10 } });
    await reply(socket, {});
    expect(lastSent(socket)).toMatchObject({ uri: "ssap://system.launcher/launch", payload: { id: "com.webos.app.home" } });
    expect((await driver.getState(offDevice)).values.power).toBe("on");
  });

  test("Power On on a TV that reports itself Active leaves its screen and volume alone", async () => {
    const socket = await connectOff();
    const command = driver.executeCommand(offDevice, powerOn);
    await flushMicrotasks();
    await reply(socket, { state: "Active" });
    await command;
    const sent = socket.sentMessages.length;
    await jest.advanceTimersByTimeAsync(STANDBY_WAKE_TIMEOUT_MS);
    const uris = socket.sentMessages.slice(sent).map((m) => JSON.parse(m).uri);
    expect(uris).not.toContain("ssap://audio/setVolume");
    expect(uris).not.toContain("ssap://system.launcher/launch");
  });

  test("powerFromLgState maps webOS power states", () => {
    expect(powerFromLgState("Active")).toBe("on");
    expect(powerFromLgState("Screen Off")).toBe("on");
    expect(powerFromLgState("Active Standby")).toBe("off");
    expect(powerFromLgState("Suspend")).toBe("off");
    expect(powerFromLgState(undefined)).toBeUndefined();
  });

  test("a normal reconnect (no Power On from Hearth) leaves the screen and volume alone", async () => {
    const connectPromise = driver.connect(offDevice).catch(() => undefined);
    await answerLatestAttempt();
    await connectPromise;
    const socket = MockWebSocket.latest();
    const sentAfterConnect = socket.sentMessages.length;
    await jest.advanceTimersByTimeAsync(POWER_ON_SETUP_SETTLE_MS * 2);
    expect(socket.sentMessages.length).toBe(sentAfterConnect);
  });

  test("disconnect() during the burst cancels it", async () => {
    await driver.executeCommand(offDevice, powerOn);
    await jest.advanceTimersByTimeAsync(WAKE_BURST_INTERVAL_MS);
    await failLatestAttempt();
    expect((await driver.getState(offDevice)).values.waking).toBe(true);
    await driver.disconnect(offDevice);
    expect((await driver.getState(offDevice)).values.waking).toBe(false);

    await jest.advanceTimersByTimeAsync(WAKE_BURST_WINDOW_MS * 2);
    expect(MockWebSocket.instances.length).toBe(1);
    expect((await driver.getState(offDevice)).connection).toBe("disconnected");
  });
});

// ADR-HEARTH-223: a TV that positively refuses its saved client-key is flagged, and rePair() registers it again from scratch.
describe("LgWebOsDriver re-pair", () => {
  const PAIRING_TIMEOUT_MS = 30000;
  const FIRST_BACKOFF_MS = 2000;
  const PROMPT_REPLY_PAYLOAD = { pairingType: "PROMPT", returnValue: true };
  let driver: LgWebOsDriver;
  let pairedDevice: Device;

  function lastRequest(socket: MockWebSocket): { id: string } {
    return JSON.parse(socket.sentMessages[socket.sentMessages.length - 1]);
  }

  /** Opens the socket and returns the register message the driver sent on it. */
  async function openAndReadRegister(socket: MockWebSocket): Promise<{ id: string; payload: Record<string, unknown> }> {
    socket.simulateOpen();
    await flushMicrotasks();
    return JSON.parse(socket.sentMessages[0]);
  }

  /** Accepts the pairing with `clientKey` and answers the three reads connect() makes straight afterwards. */
  async function approveAndFinishConnect(socket: MockWebSocket, registerId: string, clientKey: string): Promise<void> {
    socket.simulateMessage({ type: "registered", id: registerId, payload: { "client-key": clientKey } });
    const replies = [{ returnValue: true, volume: 15, mute: false }, { returnValue: true, devices: [] }, { returnValue: true, launchPoints: [] }];
    for (const payload of replies) {
      await flushMicrotasks();
      socket.simulateMessage({ type: "response", id: lastRequest(socket).id, payload });
    }
    await flushMicrotasks();
  }

  /** Fails the register on `socket` the way a TV does that shows a prompt nobody answers. */
  async function leavePromptUnanswered(socket: MockWebSocket): Promise<void> {
    const register = await openAndReadRegister(socket);
    socket.simulateMessage({ type: "response", id: register.id, payload: PROMPT_REPLY_PAYLOAD });
    await jest.advanceTimersByTimeAsync(PAIRING_TIMEOUT_MS);
  }

  beforeEach(() => {
    jest.useFakeTimers();
    installMockWebSocket();
    global.fetch = jest.fn();
    mockLoadConfig.mockReset();
    driver = new LgWebOsDriver();
    pairedDevice = { ...device, config: { ipAddress: "192.168.1.70", hwaddr: "AA:BB:CC:DD:EE:FF", clientKey: "stale-key" } };
  });

  afterEach(async () => {
    await driver.disconnect(pairedDevice);
    jest.useRealTimers();
  });

  test("a saved client-key answered with an unanswered approval prompt flags the device as needing a re-pair", async () => {
    const attempt = driver.connect(pairedDevice).catch((error: unknown) => error);

    await leavePromptUnanswered(MockWebSocket.latest());

    expect(await attempt).toBeInstanceOf(Error);
    const state = await driver.getState(pairedDevice);
    expect(state.connection).toBe("disconnected");
    expect(state.values.needsRePair).toBe(true);
  });

  test("a saved client-key with no reply at all does not flag the device (a TV that is off looks exactly like this)", async () => {
    const attempt = driver.connect(pairedDevice).catch((error: unknown) => error);
    MockWebSocket.latest().simulateOpen();
    await jest.advanceTimersByTimeAsync(PAIRING_TIMEOUT_MS);

    await attempt;

    expect((await driver.getState(pairedDevice)).values.needsRePair).toBeUndefined();
  });

  test("rePair() registers with the identical pairing manifest and no client-key, so the TV sees the same app asking again", async () => {
    driver.connect(pairedDevice).catch(() => undefined);
    const normalRegister = await openAndReadRegister(MockWebSocket.latest());
    expect(normalRegister.payload["client-key"]).toBe("stale-key");

    driver.rePair(pairedDevice).catch(() => undefined);
    await flushMicrotasks(10);
    const freshRegister = await openAndReadRegister(MockWebSocket.latest());

    const { "client-key": _savedKey, ...normalWithoutKey } = normalRegister.payload;
    expect(freshRegister.payload["client-key"]).toBeUndefined();
    expect(freshRegister.payload).toEqual(normalWithoutKey);
  });

  test("rePair() abandons a connect that is still waiting with the old key instead of joining it", async () => {
    driver.connect(pairedDevice).catch(() => undefined);
    await openAndReadRegister(MockWebSocket.latest());
    const socketsBefore = MockWebSocket.instances.length;

    driver.rePair(pairedDevice).catch(() => undefined);
    await flushMicrotasks(10);

    expect(MockWebSocket.instances.length).toBe(socketsBefore + 1);
  });

  test("an approved re-pair keeps the device's identity and other settings and stores only the new client-key", async () => {
    const rePairing = driver.rePair(pairedDevice);
    await flushMicrotasks(10);
    const socket = MockWebSocket.latest();
    const register = await openAndReadRegister(socket);

    await approveAndFinishConnect(socket, register.id, "fresh-key");
    await rePairing;

    expect(pairedDevice.id).toBe("lg-1");
    expect(pairedDevice.name).toBe("Bedroom LG");
    expect(pairedDevice.config).toEqual({ ipAddress: "192.168.1.70", hwaddr: "AA:BB:CC:DD:EE:FF", clientKey: "fresh-key" });
    const state = await driver.getState(pairedDevice);
    expect(state.connection).toBe("connected");
    expect(state.values.needsRePair).toBeUndefined();
  });

  test("a re-pair nobody approves leaves the old client-key in place and says so plainly", async () => {
    const rePairing = driver.rePair(pairedDevice).catch((error: unknown) => error);
    await flushMicrotasks(10);

    await leavePromptUnanswered(MockWebSocket.latest());

    const failure = await rePairing;
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/Timed out waiting for pairing approval/);
    expect(pairedDevice.config?.clientKey).toBe("stale-key");
  });

  test("after a failed re-pair the normal background retry carries on using the old client-key", async () => {
    const rePairing = driver.rePair(pairedDevice).catch(() => undefined);
    await flushMicrotasks(10);
    await leavePromptUnanswered(MockWebSocket.latest());
    await rePairing;
    const socketsBefore = MockWebSocket.instances.length;

    await jest.advanceTimersByTimeAsync(FIRST_BACKOFF_MS + 1);
    expect(MockWebSocket.instances.length).toBe(socketsBefore + 1);
    const retryRegister = await openAndReadRegister(MockWebSocket.latest());

    expect(retryRegister.payload["client-key"]).toBe("stale-key");
  });

  test("the driver offers a re-pair, so the app can show the action for it", () => {
    expect(typeof driver.rePair).toBe("function");
  });
});
