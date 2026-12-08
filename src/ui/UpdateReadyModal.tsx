import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { theme } from "./theme";

interface UpdateReadyModalProps {
  visible: boolean;
  onApply: () => void;
  onLater: () => void;
}

/**
 * ADR-HEARTH-243 (Sean, 2026-12-07): the banner version of "an update is ready" was still being
 * missed — it's dismissable screen furniture, easy to glance past. Since Hearth is single-household
 * software (not a public app where a forced interstitial would be hostile UX), Sean asked for this
 * to be unmissable: a full-screen modal that blocks the rest of the app until the person taps
 * "Update Now" or "Later". Deliberately keeps the *choice* between the two rather than forcing
 * "Update Now" alone (ADR-HEARTH-017/084/086's reasoning still applies — a device mid-command
 * shouldn't get yanked into a reload the instant the modal appears), but a dismissed "Later" tap
 * re-shows this same modal the next time the app opens or comes to the foreground, so it can't be
 * swiped past and forgotten the way the banner could.
 */
export function UpdateReadyModal({ visible, onApply, onLater }: UpdateReadyModalProps) {
  return (
    <Modal visible={visible} transparent animationType="fade" statusBarTranslucent onRequestClose={onLater}>
      <View style={styles.backdrop}>
        <View style={styles.card} accessibilityRole="alert" accessibilityLiveRegion="assertive">
          <Ionicons name="cloud-download-outline" size={28} color={theme.accentEnd} />
          <Text style={styles.title}>Update ready</Text>
          <Text style={styles.body}>A new version of Hearth has been downloaded. Restart now to use it.</Text>
          <Pressable style={styles.primaryButton} onPress={onApply} accessibilityRole="button" accessibilityLabel="Restart now to update">
            <Text style={styles.primaryLabel}>Update Now</Text>
          </Pressable>
          <Pressable style={styles.secondaryButton} onPress={onLater} accessibilityRole="button" accessibilityLabel="Remind me later">
            <Text style={styles.secondaryLabel}>Later</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.6)",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing.lg,
  },
  card: {
    width: "100%",
    maxWidth: 360,
    backgroundColor: theme.surfaceRaised,
    borderRadius: theme.radius.lg,
    borderWidth: 1,
    borderColor: theme.border,
    padding: theme.spacing.lg,
    alignItems: "center",
    gap: theme.spacing.sm,
  },
  title: { color: theme.textPrimary, fontSize: theme.type.title, fontWeight: "700" },
  body: { color: theme.textSecondary, fontSize: theme.type.label, textAlign: "center" },
  primaryButton: {
    marginTop: theme.spacing.sm,
    alignSelf: "stretch",
    backgroundColor: theme.accentEnd,
    borderRadius: theme.radius.sm,
    paddingVertical: theme.spacing.sm,
    alignItems: "center",
  },
  primaryLabel: { color: theme.background, fontWeight: "700", fontSize: theme.type.label },
  secondaryButton: { alignSelf: "stretch", paddingVertical: theme.spacing.sm, alignItems: "center" },
  secondaryLabel: { color: theme.textTertiary, fontSize: theme.type.label },
});
