import { useRef } from "react";
import { PanResponder, StyleSheet, View } from "react-native";
import { isCompletedSwipeBack } from "./useSwipeBackGesture";

// ADR-HEARTH-237 (2026-12-06, Sean: "we lost the swipe to go back feature at some point"):
// useSwipeBackGesture's handlers sat on the screen's wrapping View, around a ScrollView. On iOS
// the native scroll view starts its own pan as soon as the finger moves (and the remote screen's
// buttons claim the touch first in React Native's bubble order), so the wrapper's swipe was cut
// off before it could finish. This strip is a sibling ON TOP of the ScrollView, not inside it:
// a touch that starts here never reaches the scroll view or a button, so nothing can take it away.
// It is narrower than the remote screen's own side padding at normal scale, so it doesn't cover
// controls.

export const SWIPE_BACK_EDGE_WIDTH = 16;

export function SwipeBackEdge({ onBack }: { onBack: () => void }) {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderRelease: (_event, gesture) => {
        if (isCompletedSwipeBack(gesture.dx) && Math.abs(gesture.dx) > Math.abs(gesture.dy)) onBackRef.current();
      },
    })
  ).current;
  return <View style={styles.edge} {...responder.panHandlers} accessible={false} importantForAccessibility="no-hide-descendants" />;
}

const styles = StyleSheet.create({
  edge: { position: "absolute", left: 0, top: 0, bottom: 0, width: SWIPE_BACK_EDGE_WIDTH, zIndex: 10, elevation: 10 },
});
