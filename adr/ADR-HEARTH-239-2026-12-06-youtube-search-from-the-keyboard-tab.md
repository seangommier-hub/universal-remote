# ADR-HEARTH-239: YouTube search from the Keyboard tab (apps with their own letter grid)

**Date:** 2026-12-06
**Status:** Accepted, implemented, tested (not yet confirmed on Sean's LG)
**Follows:** ADR-HEARTH-136, ADR-HEARTH-220

## Context

Sean: "the alphabetic keypad doesn't work on youtube and other apps search bar."

The Keyboard tab types with `ssap://com.webos.service.ime/insertText`, which only reaches a field
using the webOS system keyboard (the TV's web browser, LG's own search, settings). YouTube, Netflix,
Prime and similar apps draw their own letter grid under the search bar, so there is no system text
field for insertText to fill. Users report the same for physical Bluetooth keyboards in those apps.
No webOS remote API types into those grids.

YouTube does accept a search when launched: `system.launcher/launch` with `id: youtube.leanback.v4`
and `contentId: https://www.youtube.com/results?search_query=<query>` (LG users on the Home
Assistant community forum report this working). No equivalent search link is known for Netflix or Prime.

## Decision

- New capability `appSearch` (`args: { service: "youtube", query }`), declared by the LG driver,
  which sends that launch. Other services are refused with a clear error.
- The Keyboard tab shows **"Search YouTube for this"** on TVs with `appSearch`: type the words, tap
  it, YouTube opens on the results. A one-line hint explains why typing doesn't reach those apps.
- The typed-text echo holds up to 100 characters (was 28) and shows the end of long text.

## Consequences

- YouTube search works from the phone. Netflix, Prime and other own-grid apps still need the d-pad on
  their letter grid; typing keeps working wherever the TV's own keyboard appears.
- If a YouTube app update stops honouring the results link, the button just opens YouTube.
