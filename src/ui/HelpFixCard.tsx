import { Ionicons } from "@expo/vector-icons";
import { useState } from "react";
import { Text, View } from "react-native";
import { HelpFixDevice, helpFixDevicesFor, helpFixQuestion } from "../core/activities/helpFix";
import { CommandEngine } from "../core/engine/CommandEngine";
import { Activity, CommandStep } from "../core/types/Activity";
import { Device } from "../core/types/Device";
import { CapabilityButton } from "./CapabilityButton";
import { theme } from "./theme";

// ADR-HEARTH-240: Harmony-style Help. One question per device; only the fix for the answer given is sent.

type RowStatus = { kind: "idle" } | { kind: "fine" } | { kind: "sending" } | { kind: "sent"; what: string } | { kind: "failed"; message: string };

interface HelpFixCardProps {
  activity: Activity;
  devices: Device[];
  commandEngine: Pick<CommandEngine, "execute">;
  onDone: () => void;
}

export function HelpFixCard({ activity, devices, commandEngine, onDone }: HelpFixCardProps) {
  const entries = helpFixDevicesFor(activity, devices);
  const [status, setStatus] = useState<Record<string, RowStatus>>({});

  async function send(entry: HelpFixDevice, steps: CommandStep[], what: string) {
    setStatus((s) => ({ ...s, [entry.deviceId]: { kind: "sending" } }));
    for (const step of steps) {
      try {
        const result = await commandEngine.execute({ deviceId: step.deviceId, capability: step.capability, args: step.args }, { cause: { kind: "activity", name: activity.name } });
        if (!result.success) {
          setStatus((s) => ({ ...s, [entry.deviceId]: { kind: "failed", message: result.error?.message ?? "It didn't respond" } }));
          return;
        }
      } catch (err) {
        setStatus((s) => ({ ...s, [entry.deviceId]: { kind: "failed", message: err instanceof Error ? err.message : String(err) } }));
        return;
      }
    }
    setStatus((s) => ({ ...s, [entry.deviceId]: { kind: "sent", what } }));
  }

  return (
    <View style={styles.card}>
      <Text style={styles.headline}>Help: {activity.name}</Text>
      <Text style={styles.subtle}>Answer for anything that isn't right. Only the fix you pick is sent.</Text>
      {entries.length === 0 ? <Text style={styles.subtle}>This activity has no power or input steps to fix.</Text> : null}
      {entries.map((entry) => {
        const row = status[entry.deviceId] ?? { kind: "idle" };
        const fixLabel = entry.powerTarget === "off" ? "No, turn it off" : "No, turn it on";
        return (
          <View key={entry.deviceId} style={styles.row}>
            <Text style={styles.question}>{helpFixQuestion(entry)}</Text>
            {row.kind === "fine" && <StatusLine icon="checkmark-circle" color={theme.statusOn} text="Good" />}
            {row.kind === "sending" && <StatusLine icon="time-outline" color={theme.textTertiary} text="Sending…" />}
            {row.kind === "sent" && <StatusLine icon="checkmark-circle" color={theme.statusOn} text={`Sent ${row.what}. Check it again.`} />}
            {row.kind === "failed" && <StatusLine icon="close-circle" color={theme.statusError} text={`Couldn't reach it: ${row.message}`} />}
            <View style={styles.buttons}>
              <CapabilityButton label="Yes" variant="ghost" disabled={row.kind === "sending"} onPress={() => setStatus((s) => ({ ...s, [entry.deviceId]: { kind: "fine" } }))} />
              {entry.powerFix && (
                <CapabilityButton label={fixLabel} variant="accent" disabled={row.kind === "sending"} onPress={() => void send(entry, [entry.powerFix!], entry.powerTarget === "off" ? "power off" : "power on")} />
              )}
              {entry.inputFix.length > 0 && (
                <CapabilityButton label="Wrong input" disabled={row.kind === "sending"} onPress={() => void send(entry, entry.inputFix, "the input again")} />
              )}
            </View>
          </View>
        );
      })}
      <View style={styles.actions}>
        <CapabilityButton label="Done" variant="ghost" onPress={onDone} />
      </View>
    </View>
  );
}

function StatusLine({ icon, color, text }: { icon: "checkmark-circle" | "close-circle" | "time-outline"; color: string; text: string }) {
  return (
    <View style={styles.status}>
      <Ionicons name={icon} size={16} color={color} />
      <Text style={[styles.statusText, { color }]}>{text}</Text>
    </View>
  );
}

const styles = {
  card: {
    backgroundColor: theme.surface,
    borderRadius: theme.radius.md,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
    padding: theme.spacing.md,
    marginTop: theme.spacing.lg,
    gap: theme.spacing.sm,
  },
  headline: { color: theme.textPrimary, fontSize: theme.type.body, fontWeight: "700" as const },
  subtle: { color: theme.textTertiary, fontSize: theme.type.caption },
  row: { gap: theme.spacing.xs, paddingVertical: theme.spacing.xs, borderTopWidth: 1, borderTopColor: theme.borderSubtle },
  question: { color: theme.textSecondary, fontSize: theme.type.label, fontWeight: "600" as const },
  buttons: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: theme.spacing.sm },
  status: { flexDirection: "row" as const, alignItems: "center" as const, gap: theme.spacing.xs },
  statusText: { fontSize: theme.type.caption },
  actions: { flexDirection: "row" as const, justifyContent: "flex-end" as const, marginTop: theme.spacing.xs },
};
