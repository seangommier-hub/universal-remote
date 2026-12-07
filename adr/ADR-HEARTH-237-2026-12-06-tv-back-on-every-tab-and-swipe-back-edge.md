# ADR-HEARTH-237: TV Back on every remote tab; swipe-to-go-back fixed with an edge strip

**Date:** 2026-12-06
**Status:** Accepted, implemented, tested (not yet confirmed on Sean's iPhone)
**Follows:** ADR-HEARTH-208, ADR-HEARTH-215

## Context

Sean, directly: "there needs to be a back button and we lost the swipe to go back feature at some
point." Asked which back button, he answered: "need it on both the phone app and physical tv remote
and be useable across all screens for both."

- **TV Back.** The TV's Back key was only in the utility row (Home / Menu / Mute / Back), which
  only shows on the remote's main tab. The keypad and keyboard tabs and the touchpad screen had no
  Back at all.
- **Swipe back.** The code was never removed (`useSwipeBackGesture`, 2026-09-12). Its handlers sat on
  the wrapping View around each screen's ScrollView. A touch that starts on a button goes to the
  button first (React Native asks the deepest view first), and on iOS the native scroll view starts
  its own pan as soon as the finger moves. Either way the wrapper never saw the swipe finish. As the
  remote screen filled with controls closer to the edge, the swipe stopped working in practice.

## Decision

- **TV Back in the remote header** (`RemoteHeaderRow`), next to Power, on every tab, for any device
  with the `back` capability. Arrow-undo icon, labelled "TV Back", so it can't be confused with the
  chevron at the left that leaves the screen. Removed from the utility row so there's one, not two.
- **TV Back on the touchpad screen** too (browsing in the TV's web browser needs it).
- **`SwipeBackEdge`:** a 16 px strip on the left edge, layered above the ScrollView as a sibling, not
  inside it. A touch that starts there never reaches the scroll view or a button, and the strip
  refuses to hand the touch over (`onPanResponderTerminationRequest: false`). A rightward drag of more
  than 80 px that is more horizontal than vertical goes back. Used on the TV remote, Command Center
  remote, light, vacuum and entity screens.
- **Physical remote (Hearth V11):** its Back button already sends LG BACK, with nothing in the
  firmware that can disable it (Hearth V11 ADR-006).

## Consequences

- TV Back is one tap away on every remote tab and on the touchpad.
- Taps in the left 16 px of those screens do nothing. Content starts at the screen's own side
  padding (12 px at scale 1, plus each card's padding), so no control sits there.
- Swipe-back can't be checked end-to-end in tests; the strip's threshold and direction checks use
  the existing unit-tested predicates.
