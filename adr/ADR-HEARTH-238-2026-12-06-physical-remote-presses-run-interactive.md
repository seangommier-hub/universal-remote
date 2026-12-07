# ADR-HEARTH-238: Physical remote presses run interactive on the Pi; runner bundle builds again

**Date:** 2026-12-06
**Status:** Accepted, implemented, tested (needs the rebuilt runner copied to the Pi)
**Follows:** ADR-HEARTH-177, ADR-HEARTH-206, ADR-HEARTH-235, ADR-HEARTH-237; Pi adr/0257, adr/0372

## Context

Sean, 2026-12-06: "pass anything that can be through the pi to the esp32 ... any updates made that
are applicable to the esp screen ... and functions".

The ESP32 screen remote sends each button press to Family Command Center, which runs it through this
repo's headless runner. Three things stopped tonight's changes (and most of the remote) from reaching it:

1. **The runner only allowed the schedule-safe list** (`HEADLESS_COMMAND_CAPABILITIES`: powerOff,
   power-if-on, launchApp). The remote's volume, d-pad, OK, Back and Home presses were skipped.
2. **Generic slots didn't fit the LG.** The remote's `power` slot is a toggle, and the LG only has
   powerOn/powerOff; its `center` slot is `select`, and the LG folds OK into `selectPlayPause`.
3. **The runner bundle no longer built.** `runner/shims/fccConfig.ts` lacked
   `loadFamilyCommandCenterConfigSafely` (added by ADR-HEARTH-232/234), so esbuild failed and the Pi
   kept an older bundle.

## Decision

- `INTERACTIVE_COMMAND_CAPABILITIES` in `headlessSupport.ts`: the schedule list plus powerOn,
  volume, channel, d-pad, select/selectPlayPause/playPause/play/pause/rewind/fastForward, back, home,
  menu, inputSelection, openSourceList. Used only when the run is `interactive`.
- `POST /run-activity` takes `interactive: true` (Family Command Center sets it for button presses,
  adr/0372). Schedules and the Home Assistant webhook never do and are unchanged.
- Interactive commands use the device's real capabilities: `power` on a device without it becomes
  powerOff if connected and on, else powerOn; `select`/`playPause` on a device without them become
  `selectPlayPause`. A person pressing Power gets a real toggle on toggle-power devices too.
- `DeviceExecutor.execute("powerOn")` no longer requires a live connection first (Wake-on-LAN is for
  a device that's off). After the wake, the LG driver's ADR-HEARTH-235 setup (Home, volume 10) runs in
  the runner as it would in the app. Family Command Center keeps the runner up 90 s for this.
- The runner shim exports `loadFamilyCommandCenterConfigSafely`; the bundle builds again.
- The ESP32 screen firmware (Codex bench build) gets the ADR-HEARTH-237 Back behavior: a short press
  sends the TV's Back from any screen; holding it moves back through the remote's own menus.

## Consequences

- From the screen remote, every button now does what it says on the TV, and Power turns the LG on and off.
- The new `hearth-runner.cjs` must be copied to the Pi's `~/hearth-runner/` (it is not part of the
  Pi's auto-deploy, adr/0202). Until then the old bundle keeps skipping these presses.
- Holding volume on the screen remote repeats over the network, one press per run, so it is slower
  than the phone or IR.
