import { CapabilityId } from "./Capability";

/** How a failed command step reacts: keep going, stop the run, or retry up to N more times (ADR-HEARTH-150). */
export type StepFailurePolicy = "continue" | "stop" | "retry:1" | "retry:2" | "retry:3";

/** What a waitFor step does when its state never arrives in time. */
export type StepTimeoutPolicy = "continue" | "stop";

/** Runs one capability on one device; `args` only for capabilities that need one (inputSelection, launchApp, setVolume). */
export interface CommandStep {
  kind: "command";
  deviceId: string;
  capability: CapabilityId;
  args?: Record<string, unknown>;
  onFail?: StepFailurePolicy;
  /**
   * Only for the shared `power` toggle (ADR-HEARTH-240): what the step is meant to leave the device as. Lets the
   * runner skip a toggle that would undo a device that is already on (or off), and lets Help/Fix know what to fix.
   * Absent on steps saved before it existed, which keep the old send-it-anyway behaviour.
   */
  ensure?: PowerTarget;
}

/** The power state a step is meant to leave its device in (ADR-HEARTH-240). */
export type PowerTarget = "on" | "off";

/** Pauses the run for a fixed time (e.g. let a TV finish booting). */
export interface DelayStep {
  kind: "delay";
  ms: number;
}

/** Holds the run until a device's live state value equals `equals`, or `timeoutMs` passes. */
export interface WaitForStep {
  kind: "waitFor";
  deviceId: string;
  stateKey: string;
  equals: unknown;
  timeoutMs: number;
  onTimeout?: StepTimeoutPolicy;
}

export type ActivityStep = CommandStep | DelayStep | WaitForStep;

/** One repeating time an Activity runs on its own on the Family Command Center (ADR-HEARTH-177). `days` are 0 (Sunday) to 6 (Saturday); `at` is "HH:MM" 24-hour in the Pi's timezone. */
export interface ActivitySchedule {
  id: string;
  days: number[];
  at: string;
  enabled: boolean;
}

/** A named, ordered, household-shared sequence of steps, e.g. "Movie Night" (ADR-HEARTH-150). `version` is the last server version this copy is based on (0 = never synced). */
export interface Activity {
  id: string;
  name: string;
  icon?: string;
  steps: ActivityStep[];
  /** Optional automatic run times (ADR-HEARTH-177); absent on activities saved before schedules existed. */
  schedules?: ActivitySchedule[];
  /** Optional Home Assistant webhook bridge (ADR-HEARTH-183); absent on activities saved before it existed. */
  homeAssistant?: ActivityHomeAssistant;
  version: number;
  updatedAt: string;
  updatedBy?: string;
}

/**
 * Home Assistant webhook bridge for one Activity (ADR-HEARTH-183), both directions optional and off by
 * default. `incomingWebhookId` is an opaque per-webhook secret created on this phone (never the shared
 * HEARTH_API_TOKEN) -- POSTing to the Pi's `/ha-webhook/<id>` runs this Activity. `outgoingWebhookUrl` is
 * pasted from Home Assistant's own "webhook trigger" automation UI; whenever this Activity runs, a small
 * JSON event is POSTed there.
 */
export interface ActivityHomeAssistant {
  incomingWebhookId?: string;
  outgoingWebhookUrl?: string;
}

/** A schedule the Family Command Center fires on its own. */
export interface ActivityTrigger {
  id: string;
  activityId: string;
  kind: "time";
  at: string;
  days: number[];
  enabled: boolean;
}

export type StepStatus = "ok" | "failed" | "skipped";

/** Outcome of one step of a run. */
export interface StepResult {
  index: number;
  status: StepStatus;
  error?: string;
  /** Phone-only explanation shown in results, e.g. "Already on" for a step the runner left out (ADR-HEARTH-240). Never sent to the Pi: buildActivityRun copies only index/status/error. */
  note?: string;
}

/** Everything a finished run reports to Family Command Center (POST activity-runs). */
export interface ActivityRun {
  runId: string;
  activityId: string;
  activityName: string;
  startedAt: string;
  finishedAt: string;
  by: string;
  steps: StepResult[];
}
