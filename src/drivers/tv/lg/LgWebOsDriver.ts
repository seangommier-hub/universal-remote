import { DeviceDriver, StateChangeListener } from "../../../core/drivers/DeviceDriver";
import { CapabilityId, NavigationDirection, StreamingService } from "../../../core/types/Capability";
import { Command, CommandResult } from "../../../core/types/Command";
import { Device } from "../../../core/types/Device";
import { DeviceState, PlaybackState } from "../../../core/types/DeviceState";
import { logger } from "../../../core/logging/logger";
import { LgWebOsClient, LgWebOsConfig } from "./LgWebOsClient";
import { sendDigitSequence } from "../../../core/util/sendDigitSequence";
import { findMacByIp } from "../../../discovery/familyCommandCenterDeviceLookup";
import { findMovedAddress, backfillHwaddr } from "../../shared/selfHeal";
import { sendWakeOnLan } from "../../../core/network/wakeOnLan";
import { startConnectionHeartbeat } from "../../shared/connectionHeartbeat";
import { withBackoffJitter } from "../../shared/backoffJitter";
import { WakeBurstController, withWaking } from "../../shared/wakeBurst";
import { connectWithFreshPairing } from "../../shared/connectWithFreshPairing";
import { flagRejectedPairing } from "../../shared/savedPairingRejected";
import { tryAutoWakeOnLan } from "../../shared/autoWakeOnReconnect";

const LOG_SCOPE = "LgWebOsDriver";
// A returning app should know quickly whether a TV connection survived; longer than this and a reconnect is cheaper.
const LIVENESS_PROBE_TIMEOUT_MS = 3000;
// ADR-HEARTH-229: real-hardware finding, 2026-10-15 — a TV waking from deep standby can answer the
// pairing handshake before ssap://audio/getVolume (the heartbeat's own liveness probe) is ready,
// tearing the brand-new connection down as "dead" seconds after it was made. 30s is a generous but
// bounded allowance for a TV to finish booting; a connection that's still genuinely unresponsive
// once this elapses is torn down exactly as before this grace period existed.
const HEARTBEAT_POST_CONNECT_GRACE_MS = 30000;

export const LG_WEBOS_DRIVER_ID = "lg-webos-wss3001";
/** The config field holding the TV's pairing credential (ADR-HEARTH-223 clears and re-learns only this one). */
const LG_CLIENT_KEY_FIELD = "clientKey";

// "powerOff" is real SSAP (ssap://system/turnOff), sent over the live socket like every other
// command. "powerOn" (ADR-HEARTH-102, 2026-09-19) is NOT SSAP at all — SSAP has no documented way
// to turn a TV on, only to turn it off — it's Wake-on-LAN, handled entirely in executeCommand
// below without ever touching LgWebOsClient, since a fully-off TV has no socket to send SSAP over
// in the first place. See ADR-HEARTH-006 for the original gap this closes.
//
// inputSelection is now implemented (real-hardware ask, 2026-09-10: "there also needs to be an
// input button") via ssap://tv/getExternalInputList + ssap://tv/switchInput, both confirmed
// against hobbyquaker/lgtv2 (this driver's existing reference). Unlike Roku/Sony's fixed
// hdmi1/hdmi2/hdmi3 buttons, LG's actual input ids and labels vary per TV/config and aren't
// knowable in advance — read live off the TV after connecting (refreshInputList below) and
// exposed as `state.values.inputs`, not hardcoded. The exact response field names couldn't be
// pinned down to one authoritative source (community references disagree between `devices[].id`
// and `devices[].appId`) — refreshInputList checks both rather than assuming one.
const LG_CAPABILITIES: CapabilityId[] = [
  "powerOff",
  "powerOn",
  "volumeUp",
  "volumeDown",
  "setVolume",
  "mute",
  "channelUp",
  "channelDown",
  "directionalNavigation",
  "back",
  "home",
  "menu",
  "setChannel",
  "launchApp",
  "inputSelection",
  // Real-hardware confirmation, Sean directly (2026-09-20, ADR-HEARTH-114): his real LG TV's own
  // included Magic Remote already performs select, play, AND pause via one physical OK/wheel-click
  // button — no separate play/pause button exists on it. That's the exact same `ENTER` button code
  // this case already sent for plain "select" (see the case below), so folding playPause into it
  // replicates the real remote exactly rather than reintroducing ADR-HEARTH-068's guessing problem
  // (which is real, but specific to Roku's ECP — see Capability.ts's selectPlayPause entry for the
  // full citation of why this doesn't generalize back to Roku). Subscribable
  // ssap://com.webos.media/getForegroundAppInfo (live playState pushes, hobbyquaker/lgtv2) still
  // drives this button's cosmetic icon — same best-effort treatment as this driver's other
  // inferred fields, including the known firmware caveat (some older webOS versions 404 this
  // subscription).
  "selectPlayPause",
  // ADR-HEARTH-139: real SSAP media.controls, confirmed accepted live by the TV while Netflix was in front.
  "play",
  "pause",
  "rewind",
  "fastForward",
  // Real-hardware research (2026-09-16, ADR-HEARTH-072): `ssap://com.webos.service.ime/insertText`
  // is documented directly in LG's own official "Connect SDK" (2014, LG Electronics), adopted
  // verbatim by the openHAB LG webOS binding's LGWebOSTVKeyboardInput.java — see Capability.ts's
  // textEntry entry for the full citation. Notably, PAIRING_MANIFEST (LgWebOsClient.ts) already
  // requests the "CONTROL_INPUT_TEXT" permission and always has, unused until now.
  "textEntry",
  // Real ask (2026-10-06, Sean, directly): "the mouse is not working nor keyboard" -- see
  // Capability.ts's pointerMove/pointerClick entry for the full root cause. PAIRING_MANIFEST
  // already requests "CONTROL_MOUSE_AND_KEYBOARD" and always has, unused until now -- same
  // situation as CONTROL_INPUT_TEXT above before textEntry existed. No re-pairing needed.
  "pointerMove",
  "pointerClick",
  "appSearch",
];

// See Capability.ts's playPause entry. "playing"/"paused" map directly off the TV's own
// `playState` field; anything else (starting, loaded, no foreground media, or a firmware that
// doesn't support the subscription at all) collapses to "stopped" — same deliberately-coarse
// treatment as RokuEcpDriver's own normalizer.
function normalizePlaybackState(rawState: string | undefined): PlaybackState {
  if (rawState === "playing") return "playing";
  if (rawState === "paused") return "paused";
  return "stopped";
}

const DIRECTION_BUTTONS: Record<NavigationDirection, string> = {
  up: "UP",
  down: "DOWN",
  left: "LEFT",
  right: "RIGHT",
};

// Real webOS app IDs — confirmed 2026-09-10. "netflix" and "youtube.leanback.v4" are documented
// directly in hobbyquaker/lgtv2 (the reference implementation this driver already cites); "amazon"
// and "hulu" are corroborated across multiple independent community sources (Home Assistant's LG
// integration, RTI's commercial driver notes) but not in that primary reference itself — flagged
// here in case a specific TV model turns out to use a different id for either.
const LG_APP_IDS: Record<StreamingService, string> = {
  netflix: "netflix",
  hulu: "hulu",
  primeVideo: "amazon",
  youtube: "youtube.leanback.v4",
};

function requireConfig(device: Device): LgWebOsConfig {
  const ipAddress = device.config?.ipAddress;
  if (typeof ipAddress !== "string") {
    throw new Error(`Device ${device.id} is missing LG config (config.ipAddress) — pair it first`);
  }
  const clientKey = device.config?.[LG_CLIENT_KEY_FIELD];
  return { ipAddress, clientKey: typeof clientKey === "string" ? clientKey : undefined };
}

/**
 * Driver for LG webOS TVs over the community SSAP WebSocket protocol, encrypted port
 * (wss://<ip>:3001) — per ADR-HEARTH-006/014, TVs from roughly 2023 onward (confirmed against
 * Sean's real TV) only accept this port, not the unencrypted ws://3000 this driver used
 * originally. React Native's WebSocket can't trust LG's private-CA certificate directly, so
 * `LgWebOsClient` always connects through Family Command Center's relay (ADR-HEARTH-011/014),
 * which does the actual TLS connection server-side where certificate trust is configurable.
 *
 * Volume/mute state uses inferred field names (`volume`, `mute`) — LG's official docs for this
 * reverse-engineered protocol don't publish a payload schema, so these are best-effort and degrade
 * to `undefined` rather than crash if wrong. volumeUp/volumeDown genuinely need a read-back
 * (ssap://audio/getVolume) since the TV's own response to those doesn't carry the resulting level;
 * setVolume/mute set an exact, already-known value instead and skip it (ADR-HEARTH-179), relying on
 * the connection heartbeat's periodic probe to correct any drift from e.g. the physical remote.
 * Power and nav/menu state are optimistic (no verified read-back).
 */
// Real-hardware ask (2026-09-09), Sean directly: "once the remote is connected it should never
// lose connection." A dropped WebSocket can't literally be prevented (router hiccups, the TV
// going to standby, a relay restart), but the drop can be made invisible: retry automatically,
// with backoff, until it's back — rather than surfacing a permanently "disconnected" device that
// waits on a human to notice and tap something. Capped at 30s between attempts so this settles
// into a low-noise background retry rather than hammering the relay/TV forever at full speed.
// ADR-HEARTH-235 (2026-12-06, Sean): "the hearth app is starting the tv on a static type screen,
// the black and white scrambled pixels, instead of the home menu on the lg tv" and "set it to set
// the volume to 10 on the powering on." A Wake-on-LAN power-on brings the TV back to whatever it
// was last showing; when that was the Live TV tuner with no antenna signal, the screen is snow.
// After a power-on that Hearth itself sent, the first successful connect opens the webOS Home
// screen and sets the volume to 10. Only Hearth's own Power On triggers this (never a reconnect
// after a network blip, and never a TV that was already on), and only within the window below.
export const POWER_ON_VOLUME = 10;
export const POWER_ON_SETUP_WINDOW_MS = 90000;
// Let the TV finish bringing up its last input before replacing it, so Home is not pushed
// behind the Live TV app the TV starts at boot.
export const POWER_ON_SETUP_SETTLE_MS = 1500;
const LG_HOME_APP_ID = "com.webos.app.home";
const LG_POWER_STATE_URI = "ssap://com.webos.service.tvpower/power/getPowerState";
/** ADR-HEARTH-241: how long to wait for a TV whose socket stayed up in standby to finish waking before the power-on setup. */
export const STANDBY_WAKE_TIMEOUT_MS = 20000;
export const STANDBY_WAKE_POLL_MS = 1000;
/** Used when the TV can't report its power state at all: give it this long to wake, then run the setup anyway. */
export const STANDBY_WAKE_FALLBACK_MS = 4000;

/**
 * ADR-HEARTH-241: webOS power states. "Active Standby" (Quick Start+) and "Suspend" keep the network, and often the
 * SSAP socket, alive while the screen is off, so a live socket alone does not mean the TV is on.
 */
export function powerFromLgState(state: unknown): "on" | "off" | undefined {
  if (typeof state !== "string") return undefined;
  if (state === "Active" || state === "Screen Off" || state === "Screen Saver") return "on";
  if (state === "Active Standby" || state === "Suspend" || state === "Power Off") return "off";
  return undefined;
}

const RECONNECT_BASE_DELAY_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 30000;

// Real-hardware finding (2026-09-12, live against Sean's actual TV — a 2020 LG 75UN7370PUE,
// webOS ~5.0): ssap://com.webos.media/getForegroundAppInfo (the live subscription above) 404s on
// this firmware — confirmed directly, not inferred. A polling fallback against the older
// ssap://com.webos.applicationManager/getForegroundAppInfo (foreground app id only, no real
// playState) was tried and then reverted the same night, per Sean directly: "the play pause center
// button should only be during the time content is playing but should be a selection button
// otherwise. in the current state nothing can be selected." Treating "a known streaming app is
// merely foregrounded" as "playing" was wrong far more often than right — Netflix/YouTube/etc. stay
// foregrounded the whole time a user is just browsing their menus, not actually playing anything,
// which meant Select (the far more frequently needed function) was hidden almost permanently on
// this TV. No reliable middle ground exists with only an app-id signal available: leaving
// playbackState unset on subscription failure (Select always shown, the original, safe default) is
// strictly more correct than guessing wrong most of the time. Play/pause simply isn't available on
// this firmware without the real subscription — an accepted hardware limitation, not a gap to
// paper over with a worse heuristic.

export class LgWebOsDriver implements DeviceDriver {
  id = LG_WEBOS_DRIVER_ID;
  displayName = "LG webOS TV (WebSocket, encrypted via relay)";

  private clients = new Map<string, LgWebOsClient>();
  private heartbeatStops = new Map<string, () => void>();
  private states = new Map<string, DeviceState>();
  private listeners = new Map<string, Set<StateChangeListener>>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // ADR-HEARTH-144: after a Wake-on-LAN packet, retry connecting on a fast fixed cadence for a short
  // window instead of waiting out the slow backoff. While active it owns reconnecting for the device.
  private wakeBursts = new WakeBurstController((deviceId, active) => this.setState(deviceId, withWaking(this.states.get(deviceId), active)));
  // Real-hardware finding (2026-09-09), traced during a same-night review (not yet reproduced
  // live, but the sequence is concrete): connect() can now be triggered from several independent
  // places (startup, AppState foreground resume, opening the remote screen, a scheduled
  // reconnect) — nothing stopped two calls for the same device from racing. Two problems that
  // created: (1) if disconnect() ran while an older connect() was still awaiting its handshake,
  // that attempt could still resolve afterward and resurrect a "removed" device's client/state;
  // (2) a successful-but-since-superseded client's own onDisconnect hook stayed wired, so its
  // eventual (real) close would kill a perfectly healthy newer connection. A generation counter
  // per device, bumped on every connect()/disconnect() and checked after every await before any
  // client/state write, closes both — a stale attempt's writes are silently dropped, and its
  // socket is explicitly closed rather than left orphaned.
  private generations = new Map<string, number>();
  // Real-hardware finding (2026-09-09), confirmed live via Family Command Center's relay logs
  // with real timestamps: the TV's SSAP socket doesn't reject a second simultaneous connection
  // attempt — it just never responds to it, hanging until the relay's own timeout kills it
  // ("Timed out relaying..."), even while the first connection stays healthy and ESTABLISHED.
  // The generation counter above cleans up a redundant attempt's *result* after the fact; it
  // never stopped the redundant attempt from being made in the first place — and multiple
  // independent triggers now call connect() for the same device (startup, AppState foreground
  // resume, opening the remote screen), so two easily land close enough together to race. A
  // single in-flight promise per device means a second call while one is already connecting
  // just waits on the first instead of opening a doomed second socket.
  private inFlightConnects = new Map<string, Promise<void>>();
  // Real-hardware finding (2026-09-10), Sean directly, twice: "it needs to never ever again
  // disconnect." The backoff loop above only ever covered a connection that dropped *after*
  // succeeding (client.onDisconnect) — a connect() that fails outright (the exact case that kept
  // happening while troubleshooting his 75" LG TV's pairing) just threw the error and gave up,
  // with nothing scheduling another try. Tracked here (reset on success) so the very first
  // failure and every subsequent automatic retry share one persistent backoff count, instead of
  // every retry restarting at attempt 1.
  private reconnectAttempts = new Map<string, number>();
  // Real-hardware research (2026-09-12, ADR-HEARTH-051): one live playback-state subscription per
  // device, opened on the current client right after connect(). Tracked so a reconnect/disconnect
  // can tear down the old one before it's replaced — mirrors how `clients` itself is swapped out,
  // just for a subscription instead of the whole socket.
  private playbackUnsubscribes = new Map<string, () => void>();
  /** ADR-HEARTH-235: device id -> time Hearth sent its own Power On (Wake-on-LAN). */
  private pendingPowerOnSetup = new Map<string, number>();

  private bumpGeneration(deviceId: string): number {
    const next = (this.generations.get(deviceId) ?? 0) + 1;
    this.generations.set(deviceId, next);
    return next;
  }

  private isCurrentGeneration(deviceId: string, generation: number): boolean {
    return this.generations.get(deviceId) === generation;
  }

  getCapabilities(): CapabilityId[] {
    return LG_CAPABILITIES;
  }

  async connect(device: Device): Promise<void> {
    const existing = this.inFlightConnects.get(device.id);
    if (existing) return existing;
    const attempt = this.doConnect(device);
    const attemptGeneration = this.generations.get(device.id) ?? 0; // doConnect bumps it synchronously before its first await
    this.inFlightConnects.set(device.id, attempt);
    try {
      await attempt;
      this.reconnectAttempts.delete(device.id); // a fresh failure later starts the backoff over, not mid-escalation
    } catch (err) {
      // Real-hardware finding (2026-09-10): this used to just throw here, with nothing scheduling
      // another try — a device that failed to connect (as opposed to one that connected and then
      // dropped) never got auto-retried at all. One shared path now covers both: the very first
      // failure, a manual "Reconnect" tap that fails, and every automatic retry after it, all
      // through this same catch.
      // ADR-HEARTH-171: a failed first connect reports "disconnected" (never left at "unknown"), and a
      // disconnect() that landed while this attempt was failing must not be undone by a retry loop.
      if (this.isCurrentGeneration(device.id, attemptGeneration)) {
        const current = this.states.get(device.id);
        // ADR-HEARTH-223: a TV that answered the saved client-key with a fresh approval prompt is flagged so the app can offer a re-pair.
        this.setState(device.id, { connection: "disconnected", values: flagRejectedPairing(current?.values ?? {}, err), lastUpdated: Date.now() });
        // ADR-HEARTH-227: a TV in low-power network standby answers nothing at all until woken --
        // try that automatically before falling back to the normal slow-backoff loop, same as the
        // explicit Power On button does. Guarded on not already bursting: the burst's own internal
        // connect() retries land in this same catch, and re-triggering mid-burst would keep
        // restarting it from attempt 1, never reaching its own exhaustion fallback.
        if (!this.wakeBursts.isActive(device.id) && (await tryAutoWakeOnLan(device))) {
          this.startWakeBurst(device);
        } else {
          this.scheduleReconnect(device);
        }
      }
      throw err;
    } finally {
      if (this.inFlightConnects.get(device.id) === attempt) this.inFlightConnects.delete(device.id);
    }
  }

  /**
   * ADR-HEARTH-223: forgets this TV's saved client-key and registers again from scratch with the
   * same pairing manifest, which makes the TV show its approval prompt. Only ever called from an
   * explicit user tap (never from any retry loop). Anything already connecting with the old key is
   * abandoned first; on failure the old key is put back and the normal background retry carries on.
   */
  async rePair(device: Device): Promise<void> {
    await this.disconnect(device);
    this.inFlightConnects.delete(device.id);
    await connectWithFreshPairing(device, LG_CLIENT_KEY_FIELD, () => this.connect(device));
  }

  /**
   * Connects with one specific fallback: on ANY connect failure — not just `LgUnreachableError`
   * (socket never opens) — if this device carries a `hwaddr` (only true for devices added via
   * Family Command Center discovery), checks whether the Center currently sees that MAC at a
   * *different* IP than the one saved.
   *
   * Real-hardware finding (2026-09-10), live during a "reconnect still isn't working" report:
   * originally this only fired on `LgUnreachableError`, on the assumption a stale IP always means
   * "nothing answers there anymore." Live logs proved that assumption wrong — a saved-but-now-wrong
   * IP can have something else answer the WebSocket handshake (DHCP handed the freed address to a
   * different device once the TV moved off it), which produces a normal pairing-timeout failure,
   * not `LgUnreachableError`. That failure mode was invisible to this recovery path, so the driver
   * kept retrying the same wrong IP forever instead of ever checking whether the TV had moved.
   * Broadened to attempt re-discovery on any failure — safe to try unconditionally (same reasoning
   * already applied to `HueLightDriver`'s equivalent recovery): if the MAC lookup returns the same
   * IP already configured (the TV genuinely is still there and genuinely did forget its pairing),
   * nothing changes and the original, correctly-worded error still surfaces unchanged.
   *
   * Only retries once with the corrected address — a second real failure propagates normally into
   * the caller's own backoff loop.
   */
  private async connectClient(device: Device, config: LgWebOsConfig): Promise<{ client: LgWebOsClient; clientKey: string | undefined }> {
    const client = new LgWebOsClient(config);
    try {
      const clientKey = await client.connect();
      return { client, clientKey };
    } catch (err) {
      const hwaddr = device.config?.hwaddr;
      // Real gap found live, 2026-10-15: this never logged the actual error, so a real-hardware
      // failure left no way to tell a plain timeout apart from the TV explicitly asking for a
      // fresh on-screen pairing approval (pairingType: PROMPT) apart from the symptom alone.
      logger.warn(LOG_SCOPE, `${device.name} failed to connect at ${config.ipAddress} — checking Family Command Center for its current address`, {
        message: err instanceof Error ? err.message : String(err),
      });
      // Real-hardware finding (2026-09-10), live during a "reconnect still isn't working" report:
      // a device discovered before this driver started saving `hwaddr` (ADR-HEARTH-017) has no MAC
      // on file and can never be re-located by findCurrentIpByMac, no matter how broadly this catch
      // reacts to failure types — there's nothing to look up. Falls back to a hostname match on
      // this device's own `name`, which discovery already set from the Center's reported hostname
      // for exactly this device — same "safe to try, harmless if nothing matches" contract.
      const freshIp = await findMovedAddress(device);
      if (!freshIp || freshIp === config.ipAddress) throw err; // nothing better found — surface the original failure
      logger.info(LOG_SCOPE, `${device.name} found at a new address: ${config.ipAddress} -> ${freshIp} — retrying`);
      if (device.config) device.config.ipAddress = freshIp; // persisted the same way a fresh client-key is, in doConnect
      // Backfills the MAC this device was missing, the same way EditDeviceAddressScreen.tsx
      // does for a manually-fixed device — so the *next* time this TV moves, it's re-located by
      // the faster, more precise MAC lookup instead of needing this name-fallback again.
      await backfillHwaddr(device, freshIp);
      const retryClient = new LgWebOsClient({ ...config, ipAddress: freshIp });
      const clientKey = await retryClient.connect();
      return { client: retryClient, clientKey };
    }
  }

  private async doConnect(device: Device): Promise<void> {
    this.clearReconnectTimer(device.id);
    const generation = this.bumpGeneration(device.id);
    const config = requireConfig(device);
    // Diagnostic (2026-09-10, real-hardware troubleshooting): Sean asked whether a previous
    // pairing approval already exists for this TV — this makes that fact directly visible in the
    // Metro log for the next reconnect attempt, rather than guessing. A known client-key here
    // means the TV should recognize this app silently (no new on-screen prompt); its absence
    // means this is genuinely a first-time pairing, which unavoidably needs one physical approval
    // no matter how this attempt is retried.
    logger.info(LOG_SCOPE, `Connecting to ${device.name} (${config.ipAddress}) — ${config.clientKey ? "using a previously-saved client-key" : "no saved client-key yet, this will need a fresh on-screen approval"}`);
    const { client, clientKey } = await this.connectClient(device, config);
    if (!this.isCurrentGeneration(device.id, generation)) {
      // Superseded while connecting — a disconnect() or a newer connect() call won the race.
      // This attempt's handshake succeeded, but nothing should act on it; close cleanly rather
      // than leaving the socket open and unreferenced.
      client.close();
      return;
    }
    // Real-hardware ask (2026-09-10), Sean directly: "only have to approve one time... forever
    // remembered by the tv." Mutates the same Device object every other call site already holds a
    // reference to (App.tsx's `devices` array, the open remote screen's `screen.device`) rather
    // than routing a new value through the driver interface — cheap and consistent with how this
    // object is already treated as a mutable record elsewhere (device.config in general). Doesn't
    // persist to disk by itself; App.tsx re-saves the device after every successful connect() for
    // exactly this reason (see its own comment at those call sites).
    if (clientKey && device.config) {
      device.config.clientKey = clientKey;
    }
    // Only wired for the still-current attempt, and guarded by identity — if a *later* connect()
    // later replaces this client in `this.clients`, this closure's own comparison goes false, so
    // this specific socket closing for real (its own legitimate future disconnect) can never act
    // on behalf of whatever client has since replaced it.
    const handleDisconnect = () => {
      if (this.clients.get(device.id) !== client) return;
      this.stopHeartbeat(device.id);
      this.clients.delete(device.id);
      this.playbackUnsubscribes.get(device.id)?.();
      this.playbackUnsubscribes.delete(device.id);
      const current = this.states.get(device.id);
      this.setState(device.id, { connection: "disconnected", values: current?.values ?? {}, lastUpdated: Date.now() });
      this.scheduleReconnect(device);
    };
    client.onDisconnect = handleDisconnect;
    const previous = this.clients.get(device.id);
    if (previous && previous !== client) previous.close();
    this.playbackUnsubscribes.get(device.id)?.(); // any subscription on a superseded client — its own socket close already stops the pushes, this just drops the stale closure
    this.playbackUnsubscribes.delete(device.id);
    this.clients.set(device.id, client);
    // ADR-HEARTH-132: a socket that dies without a clean close never fires onDisconnect, so probe it.
    // ADR-HEARTH-179: this probe already calls ssap://audio/getVolume every HEARTBEAT_INTERVAL_MS
    // regardless — feeding its response into state too (probeAndSyncVolume, not just discarding it
    // for liveness) is the "periodic poll that corrects drift" setVolume/mute below now rely on
    // instead of a dedicated read-back after every volume command.
    this.stopHeartbeat(device.id);
    this.heartbeatStops.set(
      device.id,
      startConnectionHeartbeat(
        () => this.probeAndSyncVolume(device, client),
        () => {
          logger.warn(LOG_SCOPE, `${device.name} stopped answering — reconnecting`);
          client.close();
          handleDisconnect();
        },
        undefined,
        HEARTBEAT_POST_CONNECT_GRACE_MS
      )
    );
    // Successfully pairing over this socket means the TV is on right now.
    this.setState(device.id, { connection: "connected", values: { power: "on" }, lastUpdated: Date.now() });
    await this.refreshVolumeState(device, client);
    await this.refreshInputList(device, client);
    await this.refreshApps(device, client);
    this.subscribeToPlaybackState(device, client);
    const poweredOnAt = this.pendingPowerOnSetup.get(device.id);
    if (poweredOnAt !== undefined) {
      this.pendingPowerOnSetup.delete(device.id);
      if (Date.now() - poweredOnAt <= POWER_ON_SETUP_WINDOW_MS) {
        // Not awaited: connect() (and the UI's "connected" state) must not wait on this.
        void this.runPowerOnSetup(device, client);
      }
    }
  }

  /** ADR-HEARTH-235: after Hearth's own Power On, open the webOS Home screen (instead of the
   * last input, which can be a no-signal Live TV tuner showing snow) and set the volume to
   * POWER_ON_VOLUME. Best-effort: a failure is logged and never breaks the connection. */
  private async runPowerOnSetup(device: Device, client: LgWebOsClient): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, POWER_ON_SETUP_SETTLE_MS));
    if (this.clients.get(device.id) !== client) return; // superseded or disconnected meanwhile
    // Volume first: it is one quick request on the main socket, so it never waits behind the Home
    // fallback below (which may have to open the pointer socket).
    try {
      await client.call("ssap://audio/setVolume", { volume: POWER_ON_VOLUME });
      this.patchValues(device.id, { volume: POWER_ON_VOLUME, muted: false });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(LOG_SCOPE, `Could not set the power-on volume on ${device.name}`, { message });
    }
    if (this.clients.get(device.id) !== client) return;
    try {
      await client.call("ssap://system.launcher/launch", { id: LG_HOME_APP_ID });
      this.patchValues(device.id, { lastAction: "home", playbackState: "stopped" });
    } catch (err) {
      // Older webOS (before the full-screen Home app) only has the launcher bar, opened by the HOME key.
      try {
        await client.sendButton("HOME");
        this.patchValues(device.id, { lastAction: "home", playbackState: "stopped" });
      } catch (fallbackErr) {
        const message = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        logger.warn(LOG_SCOPE, `Could not open the Home screen on ${device.name} after power on`, { message, first: err instanceof Error ? err.message : String(err) });
      }
    }
  }


  /** ADR-HEARTH-179: the heartbeat's own liveness probe already calls ssap://audio/getVolume every
   * HEARTBEAT_INTERVAL_MS — this feeds that same response into cached state instead of discarding
   * it, so it doubles as the periodic correction for setVolume/mute's optimistic updates below.
   * Left to throw on failure (unlike refreshVolumeState) so the heartbeat's own failure counting
   * still works. */
  private async probeAndSyncVolume(device: Device, client: LgWebOsClient): Promise<void> {
    const payload = await client.call("ssap://audio/getVolume");
    this.patchValues(device.id, { volume: payload.volume, muted: payload.mute });
    // ADR-HEARTH-241: keep `power` observed, not assumed. Best-effort: an older TV without this call keeps its last value.
    const power = await this.readPowerState(client);
    if (power) this.patchValues(device.id, { power });
  }

  /** The TV's own power state, or undefined when it can't say (call unsupported or failed). */
  private async readPowerState(client: LgWebOsClient): Promise<"on" | "off" | undefined> {
    try {
      const payload = await client.call(LG_POWER_STATE_URI);
      return powerFromLgState(payload?.state);
    } catch {
      return undefined;
    }
  }

  /**
   * ADR-HEARTH-241 (Sean, 2026-12-06: power-on still landed on the static screen with the old volume). When the TV
   * was in standby with its socket still up, Wake-on-LAN wakes it without any reconnect, so connect()'s power-on setup
   * never ran. Wait here until the TV reports itself on, then run the same setup.
   */
  private async runSetupAfterStandbyWake(device: Device, client: LgWebOsClient): Promise<void> {
    const startedAt = Date.now();
    let sawPowerState = false;
    while (Date.now() - startedAt < STANDBY_WAKE_TIMEOUT_MS) {
      await new Promise((resolve) => setTimeout(resolve, STANDBY_WAKE_POLL_MS));
      if (this.clients.get(device.id) !== client) return; // the socket dropped: connect() will run the setup instead
      const power = await this.readPowerState(client);
      if (power !== undefined) sawPowerState = true;
      if (power === "on" || (!sawPowerState && Date.now() - startedAt >= STANDBY_WAKE_FALLBACK_MS)) {
        if (this.pendingPowerOnSetup.get(device.id) === undefined) return; // already handled elsewhere
        this.pendingPowerOnSetup.delete(device.id);
        this.patchValues(device.id, { power: "on" });
        await this.runPowerOnSetup(device, client);
        return;
      }
    }
    logger.warn(LOG_SCOPE, `${device.name} didn't report itself on after Wake-on-LAN; skipped the power-on setup`);
  }

  /** True only if this TV's live socket answers a cheap request right now (ADR-HEARTH-138). */
  async isConnectionAlive(device: Device): Promise<boolean> {
    const client = this.clients.get(device.id);
    if (!client) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.call("ssap://audio/getVolume"),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("liveness probe timed out")), LIVENESS_PROBE_TIMEOUT_MS);
        }),
      ]);
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private stopHeartbeat(deviceId: string): void {
    this.heartbeatStops.get(deviceId)?.();
    this.heartbeatStops.delete(deviceId);
  }

  async disconnect(device: Device): Promise<void> {
    this.stopHeartbeat(device.id);
    this.pendingPowerOnSetup.delete(device.id);
    this.bumpGeneration(device.id); // invalidates any connect() still in flight for this device
    this.wakeBursts.stop(device.id);
    this.clearReconnectTimer(device.id);
    this.playbackUnsubscribes.get(device.id)?.();
    this.playbackUnsubscribes.delete(device.id);
    this.clients.get(device.id)?.close();
    this.clients.delete(device.id);
    const current = this.states.get(device.id);
    this.setState(device.id, { connection: "disconnected", values: current?.values ?? {}, lastUpdated: Date.now() });
  }

  /**
   * Schedules the next automatic connect() attempt with exponential backoff — the single path
   * that covers a connection dropping after it succeeded (client.onDisconnect) *and* a connect()
   * that failed outright, including the very first attempt (connect()'s own catch, above). A
   * device already mid-connect-attempt or already awaiting a scheduled retry is left alone (the
   * dedup guard below) rather than stacking a second competing timer.
   */
  private scheduleReconnect(device: Device): void {
    if (this.reconnectTimers.has(device.id) || this.wakeBursts.isActive(device.id)) return;
    const attempt = (this.reconnectAttempts.get(device.id) ?? 0) + 1;
    this.reconnectAttempts.set(device.id, attempt);
    const delay = withBackoffJitter(Math.min(RECONNECT_BASE_DELAY_MS * 2 ** (attempt - 1), RECONNECT_MAX_DELAY_MS));
    logger.warn(LOG_SCOPE, `${device.name} not connected — retrying in ${delay / 1000}s (attempt ${attempt})`);
    const timer = setTimeout(async () => {
      this.reconnectTimers.delete(device.id);
      try {
        await this.connect(device);
        logger.info(LOG_SCOPE, `${device.name} reconnected after ${attempt} attempt(s)`);
      } catch (err) {
        // connect()'s own catch already re-scheduled the next attempt — just log this one.
        const message = err instanceof Error ? err.message : String(err);
        logger.warn(LOG_SCOPE, `Reconnect attempt ${attempt} for ${device.name} failed`, { message });
      }
    }, delay);
    this.reconnectTimers.set(device.id, timer);
  }

  /** ADR-HEARTH-144: starts the fast reconnect burst after a Wake-on-LAN packet; falls back to the normal slow backoff if the device never answers. */
  private startWakeBurst(device: Device): void {
    this.clearReconnectTimer(device.id);
    this.wakeBursts.start(
      device.id,
      async () => {
        if (!this.clients.has(device.id)) await this.connect(device);
      },
      () => this.scheduleReconnect(device)
    );
  }

  private clearReconnectTimer(deviceId: string): void {
    const timer = this.reconnectTimers.get(deviceId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(deviceId);
    }
  }

  async getState(device: Device): Promise<DeviceState> {
    return this.states.get(device.id) ?? { connection: "unknown", values: {}, lastUpdated: Date.now() };
  }

  async executeCommand(device: Device, command: Command): Promise<CommandResult> {
    // Real gap this closes (ADR-HEARTH-102): a fully-off TV has no live SSAP socket at all, so
    // this MUST run before the "not connected" check below rather than inside applyCommand —
    // powerOn is the one capability that has to work with no client present.
    if (command.capability === "powerOn") {
      return this.executeWakeOnLan(device);
    }

    // ADR-HEARTH-228: a command (e.g. tapping a d-pad button right after Power On) can land in the
    // narrow window after connect() has started but before it has set this.clients -- most visibly
    // right after a wake, since the UI's own controlsDisabled gate only clears once state.connection
    // flips to "connected", a beat after the client is actually set. Rather than fail a command that
    // would have succeeded a moment later, join whatever connect() is already in flight for this
    // device and retry once. A device with no in-flight connect at all (genuinely never connected,
    // or a connect that already finished and failed) still fails immediately, unchanged.
    const inFlightConnect = this.inFlightConnects.get(device.id);
    if (!this.clients.has(device.id) && inFlightConnect) {
      await inFlightConnect.catch(() => undefined); // its own catch already handled/logged the failure
    }

    const client = this.clients.get(device.id);
    if (!client) {
      throw new Error(`Device ${device.id} is not connected — call connect() before sending commands`);
    }

    await this.applyCommand(client, device, command);

    const state = this.states.get(device.id) ?? { connection: "connected", values: {}, lastUpdated: Date.now() };
    return {
      success: true,
      deviceId: device.id,
      capability: command.capability,
      timestamp: Date.now(),
      state: state.values,
    };
  }

  /** See SamsungTizenDriver/SonyBraviaDriver's identical helper — resolves the TV's MAC from
   * whatever discovery already saved (`hwaddr`), falling back to a fresh Family Command Center
   * lookup by IP for a device paired before hwaddr-saving existed, then broadcasts a real
   * Wake-on-LAN packet. No acknowledgment exists in this protocol — "the packet was sent" is the
   * most honest claim available; the TV's real state is only confirmed once a normal connect()
   * succeeds afterward. */
  private async executeWakeOnLan(device: Device): Promise<CommandResult> {
    const hwaddr = device.config?.hwaddr;
    const ipAddress = device.config?.ipAddress;
    const mac = typeof hwaddr === "string" ? hwaddr : typeof ipAddress === "string" ? await findMacByIp(ipAddress) : undefined;
    if (!mac) {
      throw new Error(`Cannot power on ${device.name} — no known MAC address for Wake-on-LAN yet (it needs to have been seen on the network at least once)`);
    }
    if (device.config && typeof hwaddr !== "string") device.config.hwaddr = mac;
    // ADR-HEARTH-235/241: leave a TV that is genuinely on alone. A live socket alone isn't proof (standby keeps it up),
    // so ask the TV itself; only a confirmed "on" skips the Home + volume setup.
    const client = this.clients.get(device.id);
    const connected = this.states.get(device.id)?.connection === "connected" && client !== undefined;
    // A TV that can't report its power state keeps the old rule (connected = on).
    const reportedPower = connected && client ? await this.readPowerState(client) : undefined;
    const reallyOn = connected && reportedPower !== "off";
    if (reallyOn) {
      this.pendingPowerOnSetup.delete(device.id);
    } else {
      this.pendingPowerOnSetup.set(device.id, Date.now());
    }
    await sendWakeOnLan(mac);
    this.startWakeBurst(device);
    if (!reallyOn && connected && client) void this.runSetupAfterStandbyWake(device, client);
    const state: DeviceState = {
      connection: this.states.get(device.id)?.connection ?? "disconnected",
      values: { ...this.states.get(device.id)?.values, lastAction: "powerOn" },
      lastUpdated: Date.now(),
    };
    this.setState(device.id, state);
    return {
      success: true,
      deviceId: device.id,
      capability: "powerOn",
      timestamp: Date.now(),
      state: state.values,
    };
  }

  subscribeToState(device: Device, listener: StateChangeListener): () => void {
    const set = this.listeners.get(device.id) ?? new Set<StateChangeListener>();
    set.add(listener);
    this.listeners.set(device.id, set);
    return () => set.delete(listener);
  }

  private async applyCommand(client: LgWebOsClient, device: Device, command: Command): Promise<void> {
    switch (command.capability) {
      case "powerOff":
        await client.call("ssap://system/turnOff");
        this.patchValues(device.id, { power: "off" });
        return;
      // ADR-HEARTH-235: volume is now held down for continuous change, several steps a second. A
      // getVolume read-back after every step doubled the traffic to the TV for no visible gain, so
      // each step patches the cached level by one and the heartbeat's periodic getVolume
      // (probeAndSyncVolume) corrects any drift, the same way setVolume below already works.
      case "volumeUp":
        await client.call("ssap://audio/volumeUp");
        this.stepCachedVolume(device.id, 1);
        return;
      case "volumeDown":
        await client.call("ssap://audio/volumeDown");
        this.stepCachedVolume(device.id, -1);
        return;
      case "setVolume": {
        const target = command.args?.volume;
        if (typeof target !== "number") throw new Error("setVolume requires a numeric 'volume' arg");
        await client.call("ssap://audio/setVolume", { volume: target });
        // ADR-HEARTH-179: an exact value we just set, not a relative adjustment — trust it instead
        // of paying a second ssap://audio/getVolume round trip to confirm what we already know.
        // The heartbeat's own periodic probe (probeAndSyncVolume above) still corrects any drift
        // (e.g. someone using the TV's physical remote) within one HEARTBEAT_INTERVAL_MS.
        this.patchValues(device.id, { volume: target });
        return;
      }
      case "mute": {
        // This read is load-bearing, not a verification read-back: setMute takes an explicit
        // boolean, so the current value has to be known before it can be flipped. Muting doesn't
        // change the volume level itself, so `current.volume` is patched through unchanged rather
        // than paying a second read for it (ADR-HEARTH-179).
        const current = await client.call("ssap://audio/getVolume");
        const nextMuted = !current.mute;
        await client.call("ssap://audio/setMute", { mute: nextMuted });
        this.patchValues(device.id, { volume: current.volume, muted: nextMuted });
        return;
      }
      case "channelUp":
        await client.call("ssap://tv/channelUp");
        this.patchValues(device.id, { lastAction: "channelUp" });
        return;
      case "channelDown":
        await client.call("ssap://tv/channelDown");
        this.patchValues(device.id, { lastAction: "channelDown" });
        return;
      case "play":
      case "pause":
      case "rewind":
      case "fastForward":
        await client.call(`ssap://media.controls/${command.capability}`);
        this.patchValues(device.id, { lastAction: command.capability });
        return;
      case "selectPlayPause":
        // Real-hardware confirmation, Sean directly (2026-09-20, ADR-HEARTH-114): his real Magic
        // Remote's OK/wheel-click button already does exactly this — one physical press, no
        // separate play/pause button. Always the same ENTER press regardless of what it turns out
        // to mean; see Capability.ts's selectPlayPause entry for why real webOS on-device focus
        // resolves the ambiguity that made this unsafe on Roku (ADR-HEARTH-068).
        //
        // Real-hardware finding (2026-09-20, ADR-HEARTH-117): this case used to also GUESS at
        // playbackState from command history (a streaming-app-launch + press-count heuristic,
        // 2026-09-13) to drive the button's icon. Sean, live: "it just rotates between select,
        // play, and pause and is nonsensical" — every press past the second unconditionally
        // flipped the guessed state, whether or not that press was actually toggling playback
        // (it could just as easily be more menu navigation, e.g. picking an episode). Removed
        // entirely rather than tuned again: this TV's firmware genuinely has no endpoint that
        // reports true playback state (confirmed live across every plausible SSAP query), so ANY
        // guess here is exactly the kind of "wrong more often than right" this driver's own
        // longstanding philosophy already rejects elsewhere (see this file's top-of-file comment
        // about the identical foreground-app-id guess). The icon now reflects ONLY the real,
        // pushed `playbackState` from subscribeToPlaybackState below when this TV's firmware
        // supports that subscription; otherwise it honestly stays a plain Select, matching what
        // this driver already does for playbackState everywhere else it can't verify it.
        await client.sendButton("ENTER");
        this.patchValues(device.id, { lastAction: "select" });
        return;
      case "back":
        await client.sendButton("BACK");
        this.patchValues(device.id, { lastAction: "back" });
        return;
      case "home":
        await client.sendButton("HOME");
        // Leaving to the launcher is an unambiguous "not watching anything" signal.
        this.patchValues(device.id, { lastAction: "home", playbackState: "stopped" });
        return;
      case "menu":
        await client.sendButton("MENU");
        this.patchValues(device.id, { lastAction: "menu" });
        return;
      case "textEntry": {
        // ADR-HEARTH-220: the on-screen keyboard's Delete key. LG's IME service documents
        // deleteCharacters alongside insertText (same Connect SDK source).
        if (command.args?.backspace === true) {
          await client.call("ssap://com.webos.service.ime/deleteCharacters", { count: 1 });
          this.patchValues(device.id, { lastAction: "textEntry" });
          return;
        }
        const text = command.args?.text;
        if (typeof text !== "string" || text.length === 0) {
          throw new Error("textEntry requires a non-empty string 'text' arg");
        }
        // ADR-HEARTH-136: apps with their own PIN/number screen (Netflix profile PIN) have no webOS
        // on-screen keyboard, so insertText has nothing to type into. Digits are sent as real remote
        // key presses instead, which every such screen accepts.
        if (/^[0-9]+$/.test(text)) {
          await sendDigitSequence(text, (digit) => client.sendButton(digit));
          this.patchValues(device.id, { lastAction: "textEntry" });
          return;
        }
        // replace: 0 -- append/insert at the cursor rather than clearing the field first, matching
        // LGWebOSTVKeyboardInput.java's own always-used value (see Capability.ts's textEntry
        // citation). Whether a field is already empty is the TV's own on-screen keyboard's concern,
        // not something to guess an alternate value for.
        await client.call("ssap://com.webos.service.ime/insertText", { text, replace: 0 });
        this.patchValues(device.id, { lastAction: "textEntry" });
        return;
      }
      case "pointerMove": {
        const dx = command.args?.dx;
        const dy = command.args?.dy;
        if (typeof dx !== "number" || typeof dy !== "number") {
          throw new Error("pointerMove requires numeric 'dx' and 'dy' args");
        }
        await client.sendMove(dx, dy);
        // Deliberately no patchValues/lastAction here -- a touchpad drag fires this many times a
        // second (ADR-HEARTH-215's own touchpad gesture hook), and a cursor move is not an action
        // worth remembering the way a button press or app launch is.
        return;
      }
      case "pointerClick":
        await client.sendClick();
        this.patchValues(device.id, { lastAction: "pointerClick" });
        return;
      case "setChannel": {
        const keyedDigits = command.args?.digits;
        if (typeof keyedDigits === "string") {
          // ADR-HEARTH-136: one raw remote digit press (PIN entry etc.); not a channel change.
          await sendDigitSequence(keyedDigits, (digit) => client.sendButton(digit));
          this.patchValues(device.id, { lastAction: "digit" });
          return;
        }
        const channel = command.args?.channel;
        if (typeof channel !== "number") throw new Error("setChannel requires a numeric 'channel' arg");
        // Digit button names are literal "0".."9" — sourced from hobbyquaker/lgtv2's documented
        // button list, sent over the same pointer-input socket as every other button press.
        await sendDigitSequence(channel, (digit) => client.sendButton(digit));
        this.patchValues(device.id, { channel });
        return;
      }
      case "directionalNavigation": {
        const direction = command.args?.direction as NavigationDirection | undefined;
        if (!direction || !(direction in DIRECTION_BUTTONS)) {
          throw new Error("directionalNavigation requires a valid 'direction' arg");
        }
        await client.sendButton(DIRECTION_BUTTONS[direction]);
        this.patchValues(device.id, { lastNavigation: direction });
        return;
      }
      case "launchApp": {
        // Real-hardware research (2026-09-19, ADR-HEARTH-078): 'appId' (any id from
        // state.values.apps, populated by refreshApps below) targets any installed app directly,
        // the same LG-side counterpart to Roku's identical extension (ADR-HEARTH-076) — 'service'
        // (the four fixed streaming services) still works unchanged for every existing call site.
        const service = command.args?.service as StreamingService | undefined;
        const directAppId = command.args?.appId as string | undefined;
        const resolvedAppId = directAppId ?? (service ? LG_APP_IDS[service] : undefined);
        if (!resolvedAppId) throw new Error(`launchApp requires a supported 'service' or 'appId' arg (got service=${String(service)}, appId=${String(directAppId)})`);
        // ssap://system.launcher/launch — sourced from hobbyquaker/lgtv2, same reference this
        // driver already cites for the button list and pairing manifest.
        await client.call("ssap://system.launcher/launch", { id: resolvedAppId });
        // Fresh app launch always lands on that app's own browse/home screen, never straight into
        // playback.
        // lastLaunchedAppId lets the UI's recent-apps history (ADR-HEARTH-076/078) record this
        // launch regardless of whether 'service' or 'appId' triggered it, through one generic,
        // brand-agnostic field — same pattern RokuEcpDriver.ts already established.
        this.patchValues(device.id, { lastAction: `launch:${directAppId ?? service}`, playbackState: "stopped", lastLaunchedAppId: resolvedAppId });
        return;
      }
      case "appSearch": {
        // ADR-HEARTH-239: see Capability.ts. Only YouTube has a known search deep link on webOS.
        const service = command.args?.service;
        const query = typeof command.args?.query === "string" ? command.args.query.trim() : "";
        if (service !== "youtube") throw new Error(`appSearch only supports YouTube on LG (got ${String(service)})`);
        if (!query) throw new Error("appSearch requires a non-empty 'query'");
        const contentId = `https://www.youtube.com/results?search_query=${encodeURIComponent(query).replace(/%20/g, "+")}`;
        await client.call("ssap://system.launcher/launch", { id: LG_APP_IDS.youtube, contentId });
        this.patchValues(device.id, { lastAction: "launch:youtube", playbackState: "stopped", lastLaunchedAppId: LG_APP_IDS.youtube });
        return;
      }
      case "inputSelection": {
        const input = command.args?.input;
        if (typeof input !== "string") throw new Error("inputSelection requires a string 'input' arg");
        // ssap://tv/switchInput — sourced from hobbyquaker/lgtv2. `input` here is one of the real
        // ids refreshInputList() read off this specific TV, not a guessed/hardcoded value.
        await client.call("ssap://tv/switchInput", { inputId: input });
        // Switching to e.g. an HDMI input leaves whatever app was open — same reset as Home.
        this.patchValues(device.id, { input, playbackState: "stopped" });
        return;
      }
      default:
        throw new Error(`LgWebOsDriver does not implement capability: ${command.capability}`);
    }
  }

  /**
   * Opens the live playback-state subscription (ADR-HEARTH-051) right after connect, over the
   * same SSAP socket already used for everything else. Best-effort exactly like
   * refreshVolumeState/refreshInputList below: some older webOS firmware 404s this specific
   * subscription (see LG_CAPABILITIES' selectPlayPause comment) — a failure here leaves
   * playbackState unset (the merged button's icon falls back to the plain Select/checkmark) rather
   * than failing connect().
   */
  private subscribeToPlaybackState(device: Device, client: LgWebOsClient): void {
    try {
      const unsubscribe = client.subscribe("ssap://com.webos.media/getForegroundAppInfo", (payload) => {
        const apps = Array.isArray(payload.foregroundAppInfo) ? payload.foregroundAppInfo : [];
        const first = apps[0] as Record<string, unknown> | undefined;
        const rawState = first && typeof first.playState === "string" ? first.playState : undefined;
        this.patchValues(device.id, { playbackState: normalizePlaybackState(rawState) });
      });
      this.playbackUnsubscribes.set(device.id, unsubscribe);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(LOG_SCOPE, `Could not subscribe to live playback state for ${device.name}`, { message });
    }
  }

  private stepCachedVolume(deviceId: string, delta: number): void {
    const current = this.states.get(deviceId)?.values.volume;
    if (typeof current !== "number") return; // unknown until the next heartbeat read
    this.patchValues(deviceId, { volume: Math.max(0, Math.min(100, current + delta)), muted: false });
  }

  private async refreshVolumeState(device: Device, client: LgWebOsClient): Promise<void> {
    try {
      const payload = await client.call("ssap://audio/getVolume");
      this.patchValues(device.id, { volume: payload.volume, muted: payload.mute });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(LOG_SCOPE, `Could not read back volume state for ${device.name}`, { message });
    }
  }

  // See LG_CAPABILITIES' comment on inputSelection: real input ids/labels aren't knowable ahead
  // of time, so this reads them live off the TV after every connect and stores them as
  // `state.values.inputs` for the UI to render real buttons from — never a hardcoded HDMI1/2/3
  // guess. Best-effort: a device with no external inputs, or a call this TV rejects, just leaves
  // `inputs` unset rather than failing the whole connect.
  private async refreshInputList(device: Device, client: LgWebOsClient): Promise<void> {
    try {
      const payload = await client.call("ssap://tv/getExternalInputList");
      // Real-device finding (2026-09-10): "inputs not labeled by their actual input" — the UI was
      // silently falling back to the generic hdmi1/2/3 guess with no visible sign the dynamic read
      // had failed. Rather than guess again at field names blind, this logs the exact raw response
      // — since Sean's phone runs through this same Metro instance, its console output reaches
      // this terminal too, so the next real connect() attempt should show, here, precisely what
      // this TV's firmware actually returns instead of what the reference implementation
      // (hobbyquaker/lgtv2) or community sources described.
      logger.info(LOG_SCOPE, `Raw getExternalInputList response for ${device.name}`, { payload });
      const rawDevices = Array.isArray(payload.devices) ? payload.devices : [];
      const inputs = rawDevices
        .map((entry) => {
          const record = entry as Record<string, unknown>;
          const id = typeof record.id === "string" ? record.id : typeof record.appId === "string" ? record.appId : undefined;
          if (!id) return null;
          const label = typeof record.label === "string" ? record.label : id;
          // `connected` is the TV's own report of whether a device is plugged into that port --
          // kept so the remote screen can show only active inputs (ADR-HEARTH-218).
          return typeof record.connected === "boolean" ? { id, label, connected: record.connected } : { id, label };
        })
        .filter((entry): entry is { id: string; label: string; connected?: boolean } => entry !== null)
        // Sean, directly and repeatedly (2026-09-10, again 2026-09-12): his TV reports "Sling TV" as
        // one of its real inputs but he doesn't use it and wants it gone. Originally filtered only
        // inside UniversalTvRemote.tsx's own render — a real gap found live tonight once a second
        // consumer (CreateSceneScreen, reading state.values.inputs directly for scene-building) hit
        // the same raw, unfiltered list and showed Sling TV again. Filtering here, at the one place
        // this list is actually produced, means every current and future consumer of
        // state.values.inputs agrees, instead of each screen needing its own copy of this filter.
        .filter((entry) => entry.label.trim().toLowerCase() !== "sling tv");
      if (inputs.length > 0) {
        this.patchValues(device.id, { inputs });
      } else {
        logger.warn(LOG_SCOPE, `getExternalInputList returned no parseable inputs for ${device.name} — falling back to the generic hdmi1/2/3 guess`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(LOG_SCOPE, `Could not read input list for ${device.name}`, { message });
    }
  }

  // Real-hardware research (2026-09-19, ADR-HEARTH-078): ssap://com.webos.applicationManager/
  // listLaunchPoints ("installed apps (id → title)") is documented directly in hobbyquaker/lgtv2's
  // own README, this driver's existing primary reference. The response's top-level wrapper key
  // (`{launchPoints: [...]}`) is confirmed against Home Assistant's own production
  // `aiowebostv` library (`get_apps()`: `res.get("launchPoints")`) — not guessed; that same
  // library's sibling `listApps` endpoint wraps its array under `apps` instead, which is why both
  // keys are checked below (only `listLaunchPoints` is actually called here, but the shapes are
  // corroborated together). Per-app field-name flexibility (id/appId, name/appName/title) sourced
  // from LG's own official "Connect SDK" (2014, LG Electronics) via its AppInfo.java model,
  // adopted verbatim by the openHAB LG webOS binding — the exact same dual-field-name handling
  // refreshInputList above already applies for a different endpoint. Best-effort, same treatment
  // as every other inferred field on this driver: a failed read just leaves state.values.apps
  // unset rather than failing connect().
  private async refreshApps(device: Device, client: LgWebOsClient): Promise<void> {
    try {
      const payload = await client.call("ssap://com.webos.applicationManager/listLaunchPoints");
      const rawApps = Array.isArray(payload.launchPoints) ? payload.launchPoints : Array.isArray(payload.apps) ? payload.apps : [];
      const apps = rawApps
        .map((entry) => {
          const record = entry as Record<string, unknown>;
          const id = typeof record.id === "string" ? record.id : typeof record.appId === "string" ? record.appId : undefined;
          const name = typeof record.name === "string" ? record.name : typeof record.appName === "string" ? record.appName : typeof record.title === "string" ? record.title : undefined;
          if (!id || !name) return null;
          return { id, name };
        })
        .filter((entry): entry is { id: string; name: string } => entry !== null);
      if (apps.length > 0) {
        this.patchValues(device.id, { apps });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(LOG_SCOPE, `Could not read the installed app list for ${device.name}`, { message });
    }
  }

  private patchValues(deviceId: string, patch: DeviceState["values"]): void {
    const current = this.states.get(deviceId);
    this.setState(deviceId, {
      connection: "connected",
      values: { ...current?.values, ...patch },
      lastUpdated: Date.now(),
    });
  }

  private setState(deviceId: string, state: DeviceState): void {
    this.states.set(deviceId, state);
    this.listeners.get(deviceId)?.forEach((listener) => listener(deviceId, state));
  }
}
