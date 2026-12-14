import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ViewProps } from "react-native";

interface GuardProps extends ViewProps {
  readonly enabled: boolean;
}

function resolveGuard() {
  try {
    const module = requireOptionalNativeModule<{
      readonly ViewPrototypes?: { readonly T3NativeControls_BackSwipeGuard?: unknown };
    }>("T3NativeControls");
    if (!module?.ViewPrototypes?.T3NativeControls_BackSwipeGuard) return null;
    return requireNativeView<GuardProps>("T3NativeControls", "BackSwipeGuard");
  } catch {
    return null;
  }
}
const Guard = resolveGuard();

export function NativeBackSwipeGuard(props: { readonly enabled: boolean }) {
  if (!Guard || !props.enabled) return null;
  return (
    <Guard
      enabled={props.enabled}
      pointerEvents="none"
      style={{ position: "absolute", width: 0, height: 0 }}
    />
  );
}
