import type { Tone } from "@t3tools/client-runtime/mtalk/workstreams";
import { View } from "react-native";

import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";

export function WorkstreamToneDot(props: { readonly tone: Tone; readonly size?: number }) {
  const { themeAppearance, themeVariables } = useAppearancePreferences();
  const dark = themeAppearance === "dark";
  const size = props.size ?? 8;
  const color =
    props.tone === "you"
      ? themeVariables["--color-warning-foreground"]
      : props.tone === "blocked"
        ? themeVariables["--color-danger-foreground"]
        : props.tone === "moving"
          ? dark
            ? "#34d399"
            : "#059669"
          : props.tone === "review" || props.tone === "idle"
            ? themeVariables["--color-update-foreground"]
            : themeVariables["--color-icon-muted"];

  return (
    <View
      style={
        props.tone === "review"
          ? {
              width: size,
              height: size,
              borderRadius: size / 2,
              borderWidth: 1.5,
              borderColor: color,
              backgroundColor: "transparent",
            }
          : {
              width: size,
              height: size,
              borderRadius: size / 2,
              backgroundColor: color,
            }
      }
    />
  );
}
