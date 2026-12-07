# ADR-HEARTH-240 — State-aware activities, Help/Fix and volume lock

**Date:** 2026-12-06. **Status:** Accepted.

## Request

Sean, 2026-12-06, approving the phone/Pi package from the competitive research (Hearth ADR-007, Proposed): "let's
get to chopping that wood."

## Context

The research found Harmony's lasting lessons were activities that never undo a device and a Help button for when a
step "worked" but the room is still wrong. Hearth's runner sent every power step blindly. A `power` toggle in "Watch
TV" switched off a TV that was already on, and a discrete LG power-on re-ran its Home + volume setup mid-show. The app
could retry failed steps but couldn't fix a step that succeeded on paper (an IR code that never arrived). Volume keys
always drove the TV, even when the sound comes from a soundbar.

## Decision

1. **State-aware power steps.**
   - `CommandStep.ensure?: "on" | "off"` (toggle only) says which way the step is meant to leave the device.
   - The runner leaves a power step out only when the device is live-connected and itself reports the target state.
     The result is `ok` with a phone-only `note` ("Already on").
   - Anything less certain sends the step as before: disconnected, unknown, no power value (IR-only), or a plain
     toggle without `ensure`.
   - The activity editor gives toggle-only devices "Power On" / "Power Off" choices that carry `ensure`.
   - "All On" / "All Off" set it. Remote button maps never get it (the Pi's button-map schema has no such field).
   - The Pi accepts the field from family-command-center adr/0374. Run reports are unchanged.
2. **Help/Fix.**
   - After any home-screen run, a "Help: <activity>" chip stays for 10 minutes. Results that need attention also get
     "Something not right?".
   - Help asks one question per device the activity powered or switched input on.
   - It sends only the fix for the answer: discrete power if the device has it, otherwise the toggle (safe because the
     person said it's the wrong way), or the activity's own input/app steps again.
3. **Volume lock.**
   - On a TV's remote screen, "Volume: <device>" cycles where volume up/down and mute go: the TV, or any other device
     with both volume steps.
   - Mute stays on the TV if the locked device can't mute.
   - Stored per TV on this phone (`hearth.volumeLock.v1`). The physical remote keeps using its Pi button map.

## Consequences

- Re-running an activity is safe for devices that report power. IR-only gear still relies on Help/Fix.
- No Pi schema change beyond adr/0374. Existing activities, button maps and run reports stay valid.
- Kid mode: a locked speaker receives volume from the TV screen a kid can open. The lock is set by whoever holds the
  phone. Revisit if kid mode gains a volume cap.
