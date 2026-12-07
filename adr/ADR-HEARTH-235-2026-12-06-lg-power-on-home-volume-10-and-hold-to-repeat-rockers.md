# ADR-HEARTH-235: LG Power On opens Home at volume 10; volume and channel repeat while held

**Date:** 2026-12-06
**Status:** Accepted, implemented, tested (not yet confirmed on the real TV)
**Follows:** ADR-HEARTH-102, ADR-HEARTH-144, ADR-HEARTH-179, ADR-HEARTH-211

## Context

Sean, directly:

- "the hearth app is starting the tv on a static type screen, the black and white scrambled
  pixels, instead of the home menu on the lg tv. fix that."
- "fix the volume and channel control to more reflect a normal remote that can be held down for
  continuous change of both."
- "set it to set the volume to 10 on the powering on."

Power On for the LG is Wake-on-LAN (ADR-HEARTH-102). The TV comes back on to whatever it was last
showing. When that was the Live TV tuner with no antenna signal, the screen is snow. Nothing in
Hearth was asking the TV to go anywhere after it woke.

The volume and channel rockers fired once per tap. Only the d-pad had hold-to-repeat
(ADR-HEARTH-211). Each LG volume step also paid a `getVolume` read-back, which would double the
traffic once the button repeats several times a second.

## Decision

- **Power On setup (LG).** `executeWakeOnLan` records that Hearth itself powered the TV on, unless
  the TV is already connected (it is already on, so its screen and volume are left alone). On the
  first successful connect within 90 s of that, after a 1.5 s settle, the driver:
  1. sets the volume to **10** (`ssap://audio/setVolume`), then
  2. opens the webOS Home app (`ssap://system.launcher/launch` with `com.webos.app.home`), falling
     back to the HOME key on older webOS without the full-screen Home app.
  It runs in the background, so the remote is usable at once. Failures are logged and never break
  the connection. A normal reconnect (network blip, app reopened) does not trigger it.
- **Hold-to-repeat rockers.** `useRockerHoldRepeat` gives Vol +/- and Ch +/- the same
  press-and-hold behavior as the d-pad, in both the merged hub (`DpadCluster`) and the no-d-pad
  fallback (`VolumeChannelCard`). A tap still sends exactly one step. Held past 400 ms, volume
  steps every 180 ms and channel every 550 ms (channel is slower because each change retunes the
  TV). Any running repeat stops when the controls go disabled (the TV dropping mid-hold, when a
  disabled button would never deliver its press-out) or when the screen unmounts.
- **Lighter LG volume steps.** `volumeUp`/`volumeDown` no longer read the volume back after each
  step. The cached level moves by one (clamped 0-100), and the heartbeat's periodic `getVolume`
  corrects any drift, the same approach ADR-HEARTH-179 already uses for `setVolume`.

## Consequences

- Turning the TV on from Hearth lands on the Home screen at volume 10, whatever input was last used.
- Turning it on with the TV's own remote is unchanged (Hearth didn't send that power-on).
- The volume number on the remote can be off by a step or two for up to one heartbeat interval if
  the TV ignores a step; it then snaps to the TV's real value.

## Tests

- `LgWebOsDriver.test.ts`: power-on setup order and payloads, HOME-key fallback, no setup on a
  plain reconnect, single-request volume steps, clamping at 0.
- `holdRepeatScheduler.test.ts`: volume vs channel repeat cadence.
