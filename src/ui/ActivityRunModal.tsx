import { Modal, ScrollView, View } from "react-native";
import { CommandEngine } from "../core/engine/CommandEngine";
import { StateStore } from "../core/state/StateStore";
import { Device } from "../core/types/Device";
import { ActivityResultsCard } from "./ActivityResultsCard";
import { HelpFixCard } from "./HelpFixCard";
import { theme } from "./theme";
import { LastActivityRun } from "./useActivities";

interface ActivityRunModalProps {
  lastRun: LastActivityRun | null;
  devices: Device[];
  stateStore: StateStore;
  commandEngine: Pick<CommandEngine, "execute">;
  /** Help/Fix is open for the last run (ADR-HEARTH-240), clean or not. */
  helpOpen: boolean;
  onOpenHelp: () => void;
  onCloseHelp: () => void;
  onRetryFailed: () => void;
  onDismiss: () => void;
}

/** Pops the per-step results of a home-screen activity run, but only when something did not finish; a clean run stays quiet until Help is asked for. */
export function ActivityRunModal({ lastRun, devices, stateStore, commandEngine, helpOpen, onOpenHelp, onCloseHelp, onRetryFailed, onDismiss }: ActivityRunModalProps) {
  const needsAttention = lastRun !== null && lastRun.surface === "modal" && lastRun.steps.some((step) => step.status !== "ok");
  if (!lastRun || (!needsAttention && !helpOpen)) return null;
  return (
    <Modal transparent animationType="fade" onRequestClose={helpOpen ? onCloseHelp : onDismiss}>
      <View style={{ flex: 1, backgroundColor: "#00000099", justifyContent: "center", padding: theme.spacing.xl }}>
        <ScrollView>
          {helpOpen ? (
            <HelpFixCard activity={lastRun.activity} devices={devices} commandEngine={commandEngine} onDone={onCloseHelp} />
          ) : (
          <ActivityResultsCard
            activity={lastRun.activity}
            steps={lastRun.steps}
            cancelled={lastRun.result.cancelled}
            devices={devices}
            inputsOf={(deviceId) => stateStore.get(deviceId).values.inputs}
            onRetryFailed={onRetryFailed}
            onDismiss={onDismiss}
            onOpenHelp={onOpenHelp}
          />
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}
