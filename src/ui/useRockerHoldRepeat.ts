import { useEffect } from "react";
import { CapabilityId } from "../core/types/Capability";
import { CHANNEL_HOLD_REPEAT_INTERVAL_MS, VOLUME_HOLD_REPEAT_INTERVAL_MS } from "./holdRepeatScheduler";
import { HoldRepeatHandlers, useHoldRepeat } from "./useHoldRepeat";

// ADR-HEARTH-235 (2026-12-06, Sean): "fix the volume and channel control to more reflect a normal
// remote that can be held down for continuous change of both." One tap still sends exactly one
// step. Holding past the initial delay keeps stepping until release, at a volume cadence and a
// slower channel cadence (see holdRepeatScheduler.ts). Shared by DpadCluster (the merged hub) and
// VolumeChannelCard (the no-d-pad fallback) so both rockers behave the same.

export interface RockerHoldRepeat {
  volumeUp: HoldRepeatHandlers;
  volumeDown: HoldRepeatHandlers;
  channelUp: HoldRepeatHandlers;
  channelDown: HoldRepeatHandlers;
}

export function useRockerHoldRepeat(onSend: (capability: CapabilityId) => void, disabled: boolean): RockerHoldRepeat {
  const volumeTiming = { intervalMs: VOLUME_HOLD_REPEAT_INTERVAL_MS };
  const channelTiming = { intervalMs: CHANNEL_HOLD_REPEAT_INTERVAL_MS };
  const rocker: RockerHoldRepeat = {
    volumeUp: useHoldRepeat(() => onSend("volumeUp"), undefined, volumeTiming),
    volumeDown: useHoldRepeat(() => onSend("volumeDown"), undefined, volumeTiming),
    channelUp: useHoldRepeat(() => onSend("channelUp"), undefined, channelTiming),
    channelDown: useHoldRepeat(() => onSend("channelDown"), undefined, channelTiming),
  };
  // A disabled Pressable stops delivering press events, so a hold that is still running when the
  // controls go disabled (the TV dropping mid-hold) would never see its press-out. Stop it here.
  useEffect(() => {
    if (!disabled) return;
    rocker.volumeUp.onPressOut();
    rocker.volumeDown.onPressOut();
    rocker.channelUp.onPressOut();
    rocker.channelDown.onPressOut();
    // onPressOut handlers are stable (useCallback with no deps), so only `disabled` matters here.
  }, [disabled]);
  return rocker;
}
