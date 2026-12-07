import { Ionicons } from "@expo/vector-icons";
import { Pressable, Text } from "react-native";
import { theme } from "./theme";

interface VolumeTargetRowProps {
  /** Name of the device the volume keys drive. */
  targetName: string;
  locked: boolean;
  onCycle: () => void;
}

/** "Volume: Soundbar" — tap to cycle where this remote's volume and mute keys go (ADR-HEARTH-240). */
export function VolumeTargetRow({ targetName, locked, onCycle }: VolumeTargetRowProps) {
  return (
    <Pressable
      onPress={onCycle}
      accessibilityRole="button"
      accessibilityLabel={`Volume keys control ${targetName}`}
      accessibilityHint="Double tap to send volume to a different device."
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "center",
        gap: theme.spacing.xs,
        paddingVertical: theme.spacing.xs,
        paddingHorizontal: theme.spacing.md,
        borderRadius: theme.radius.md,
        borderWidth: 1,
        borderColor: locked ? theme.accentEnd : theme.borderSubtle,
        opacity: pressed ? 0.7 : 1,
        marginTop: theme.spacing.sm,
      })}
    >
      <Ionicons name="volume-medium-outline" size={14} color={locked ? theme.accentEnd : theme.textTertiary} />
      <Text style={{ color: locked ? theme.textPrimary : theme.textTertiary, fontSize: theme.type.caption }}>Volume: {targetName}</Text>
      <Ionicons name="swap-horizontal" size={12} color={theme.textTertiary} />
    </Pressable>
  );
}
