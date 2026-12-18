import { requireOptionalNativeModule } from "expo";
import type { Action } from "expo-quick-actions";
import { Platform } from "react-native";

interface IosQuickActionLaunchControls {
  consumePendingQuickAction?(): Promise<Action | null> | Action | null;
}

const native =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<IosQuickActionLaunchControls>("T3NativeControls")
    : null;

/**
 * Consumes a cold-start iOS Home Screen Quick Action buffered natively before JS started
 * observing `expo-quick-actions` events (required under `UISceneDelegate`). Returns null on
 * non-iOS platforms and on binaries without `consumePendingQuickAction`.
 */
export async function consumePendingIosQuickAction(): Promise<Action | null> {
  if (Platform.OS !== "ios") return null;
  if (typeof native?.consumePendingQuickAction !== "function") return null;
  return (await native.consumePendingQuickAction()) ?? null;
}
