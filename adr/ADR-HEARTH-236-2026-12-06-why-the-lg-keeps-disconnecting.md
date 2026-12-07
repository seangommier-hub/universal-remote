# ADR-HEARTH-236: Why the LG keeps disconnecting, and what fixes it

**Date:** 2026-12-06
**Status:** Diagnosis recorded; network fixes are Sean's call; IR path built (Hearth V11 ADR-006)
**Follows:** ADR-HEARTH-014, ADR-HEARTH-144, ADR-HEARTH-234; family-command-center adr/0140, adr/0146, adr/0282

## Context

Sean, directly: "try and trouble shoot why i constantly have issues with it disconnecting and
being unresponsive. this should be solved with the ir transmittor on the physical remote but i
still want the phone app to work as well as the physical remote."

Diagnosed from this repo and family-command-center. No live access to the Pi or its logs from this session.

## Findings

Every LG command depends on one chain, and each link is single and unredundant:

1. **Phone -> Pi relay.** iOS can't trust the TV's `wss://3001` certificate (ADR-HEARTH-014), so the
   phone never talks to the LG directly. Every command goes through the Family Command Center WS
   relay on the Pi.
2. **Pi -> TV, and Power On too.** The downstairs LG is on the main home network
   (`192.168.1.218`, family-command-center adr/0274/0275). Power On is a Wake-on-LAN packet the Pi
   sends. (Corrected 2026-12-06: this ADR first said the LG was on the Kids Wi-Fi `ap0` at
   `10.20.30.40`. That address is from adr/0146 in September and isn't the TV's current address.)
3. **The Pi's one radio carries both its uplink and the Kids Wi-Fi `ap0`.** The chip only allows both on the same
   channel. The router changes its 5 GHz channel on its own (seen on 36/44/56/149/153/157/161).
   When that happens, the Pi's uplink or `ap0` drops, and rejoining can be refused for 5-30 minutes
   (`ASSOC-REJECT status_code=16`, adr/0282). The uplink was also measured weak (-69 to -74 dBm).
   Power save is already off. Ethernet was ruled out (no wire run). The ALFA AWUS036ACM adapter was
   recommended (adr/0282, 2026-10-26), but no later record shows it installed, and the router's
   channel is still not pinned.

So when the app says the TV is disconnected or buttons do nothing, the usual cause is the Pi's
own Wi-Fi link dropping (every LG command and Power On go through the Pi), not the app or the TV. The app already does what it can on its side: an 8 s heartbeat,
reconnect on foreground and network change, a fast retry burst after Power On, auto Wake-on-LAN,
and real relay error messages (ADR-HEARTH-132/138/144/227/234).

## Fixes, in order of effect

1. **Pin the router's 5 GHz channel to 44** (Verizon router admin page, Wi-Fi settings). That is
   `ap0`'s channel, so the Pi's two networks never conflict again. No cost, a few minutes.
2. **Install the ALFA AWUS036ACM on the Pi** and move `ap0` onto it, so the Kids Wi-Fi has its own
   radio. Must follow the no-blind-network-switch rule (keep the built-in radio as the rollback).
   Either of 1 or 2 stops the Pi's uplink being dragged around by `ap0`.
3. **Physical remote** (Hearth V11 ADR-006 v2): IR needs no network at all, and its Wi-Fi
   power-on talks to the TV directly on the main network (the ESP32 accepts the TV's certificate,
   which iOS won't), so it doesn't depend on the Pi either. The phone app keeps working alongside it.

## Decision

No app code change for this. The cause is outside the app, and the app-side recovery is already
in place. The IR firmware was written in Sean's ADRs folder
(`Hearth-Universal-Remote/Hearth_V11/07_Firmware/hearth_v11_ir`).
