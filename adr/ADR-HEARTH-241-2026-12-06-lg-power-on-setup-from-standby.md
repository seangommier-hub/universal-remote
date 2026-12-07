# ADR-HEARTH-241 — LG power-on setup also runs when the TV wakes from standby

**Date:** 2026-12-06. **Status:** Accepted. **Fixes:** ADR-HEARTH-235.

## Request

Sean, 2026-12-06: "the back button did [work], but the volume and homescreen start did not."

## Context

ADR-HEARTH-235 runs Home + volume 10 inside `connect()`, after Hearth's own Wake-on-LAN. With Quick Start+, an LG in
standby keeps its network and often its SSAP socket alive. Two things went wrong:
- Power On saw "connected", treated the TV as already on and cleared the setup.
- Even when armed, the TV woke with no reconnect, so `connect()` never ran.

The driver also kept `power: "on"` from the last connect, so the remote's power button could think a sleeping TV was
on.

## Decision

- Read `ssap://com.webos.service.tvpower/power/getPowerState` (READ_POWER_STATE is already in the pairing manifest).
  - Active, Screen Off and Screen Saver → on.
  - Active Standby, Suspend and Power Off → off.
- The heartbeat now keeps `values.power` observed. A TV that can't answer keeps its last value.
- Power On skips the setup only when the TV itself says it's on. A TV that can't report keeps the old rule
  (connected = on).
- When the socket stayed up through standby, poll power state every second, for up to 20 s, until the TV reports on.
  Then run the same setup. With no power-state support, run it after 4 s.
- When the socket drops instead, `connect()` runs the setup as before.

## Consequences

- Power On from standby lands on Home at volume 10. A TV that's really on is left alone.
- The power button and the state-aware runner (ADR-HEARTH-240) see real LG power state, not a stale "on".
- One extra small request per heartbeat.
