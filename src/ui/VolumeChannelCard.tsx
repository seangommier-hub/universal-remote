import { StyleSheet, Text, View } from "react-native";
import { CapabilityId } from "../core/types/Capability";
import { Device } from "../core/types/Device";
import { CapabilityButton } from "./CapabilityButton";
import { ROCKER_WIDTH } from "./dpadLayout";
import { has } from "./hasCapability";
import { ROCKER_LABEL_MAX_FONT_MULTIPLIER, scaleFont, shouldShowRockerLabel } from "./remoteScale";
import { remoteCardStyles } from "./remoteCardStyles";
import { theme } from "./theme";
import { useRockerHoldRepeat } from "./useRockerHoldRepeat";

interface VolumeChannelCardProps {
  device: Device;
  scale: number;
  scaledDpadSize: number;
  disabled: boolean;
  onSend: (capability: CapabilityId) => void;
}

/**
 * Fallback for a device with volume but no d-pad at all (Sony: no directionalNavigation,
 * no channel keys) — DpadCluster's merged hub needs a d-pad to anchor to, so this keeps volume
 * reachable on its own rather than disappearing.
 */
export function VolumeChannelCard({ device, scale, scaledDpadSize, disabled, onSend }: VolumeChannelCardProps) {
  // ADR-HEARTH-235: volume and channel repeat while held, like a real remote.
  const rocker = useRockerHoldRepeat(onSend, disabled);
  const showRockerLabel = shouldShowRockerLabel(scale);
  const rockerLabelSizing = { fontSize: scaleFont(theme.type.caption, scale), letterSpacing: 0.5 * scale };
  return (
    <View style={[remoteCardStyles.card, { paddingVertical: theme.spacing.md * scale, gap: theme.spacing.sm * scale, borderRadius: theme.radius.lg * scale }]}>
      <Text style={remoteCardStyles.cardLabel}>Volume &amp; Channel</Text>
      <View style={[styles.rockerRow, { gap: theme.spacing.xl * scale }]}>
        {(has(device, "volumeUp") || has(device, "volumeDown")) && (
          <View style={[remoteCardStyles.rockerColumn, { height: scaledDpadSize, width: ROCKER_WIDTH * scale, borderRadius: (ROCKER_WIDTH * scale) / 2, paddingVertical: theme.spacing.sm * scale }]}>
            {has(device, "volumeUp") && (
              <CapabilityButton
                shape="circle"
                scale={scale}
                icon="chevron-up"
                label="Vol +"
                onPress={() => {}}
                onPressIn={rocker.volumeUp.onPressIn}
                onPressOut={rocker.volumeUp.onPressOut}
                disabled={disabled}
                containerStyle={styles.dpadArrow}
              />
            )}
            {showRockerLabel && <Text style={[remoteCardStyles.rockerColumnLabel, rockerLabelSizing]} maxFontSizeMultiplier={ROCKER_LABEL_MAX_FONT_MULTIPLIER}>Vol</Text>}
            {has(device, "volumeDown") && (
              <CapabilityButton
                shape="circle"
                scale={scale}
                icon="chevron-down"
                label="Vol -"
                onPress={() => {}}
                onPressIn={rocker.volumeDown.onPressIn}
                onPressOut={rocker.volumeDown.onPressOut}
                disabled={disabled}
                containerStyle={styles.dpadArrow}
              />
            )}
          </View>
        )}
        {(has(device, "channelUp") || has(device, "channelDown")) && (
          <View style={[remoteCardStyles.rockerColumn, { height: scaledDpadSize, width: ROCKER_WIDTH * scale, borderRadius: (ROCKER_WIDTH * scale) / 2, paddingVertical: theme.spacing.sm * scale }]}>
            {has(device, "channelUp") && (
              <CapabilityButton
                shape="circle"
                scale={scale}
                icon="chevron-up"
                label="Ch +"
                onPress={() => {}}
                onPressIn={rocker.channelUp.onPressIn}
                onPressOut={rocker.channelUp.onPressOut}
                disabled={disabled}
                containerStyle={styles.dpadArrow}
              />
            )}
            {showRockerLabel && <Text style={[remoteCardStyles.rockerColumnLabel, rockerLabelSizing]} maxFontSizeMultiplier={ROCKER_LABEL_MAX_FONT_MULTIPLIER}>Ch</Text>}
            {has(device, "channelDown") && (
              <CapabilityButton
                shape="circle"
                scale={scale}
                icon="chevron-down"
                label="Ch -"
                onPress={() => {}}
                onPressIn={rocker.channelDown.onPressIn}
                onPressOut={rocker.channelDown.onPressOut}
                disabled={disabled}
                containerStyle={styles.dpadArrow}
              />
            )}
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  rockerRow: { flexDirection: "row", gap: theme.spacing.xl, alignItems: "center", justifyContent: "center" },
  // Removes the individual button chrome (background+border) CapabilityButton normally draws
  // for shape="circle" — same reasoning/escape-hatch as DpadCluster.tsx's own dpadArrow style.
  dpadArrow: { backgroundColor: "transparent", borderWidth: 0 },
});
