import {
  BRAND_MARK_ASPECT_RATIO,
  BRAND_MARK_PATH,
  BRAND_MARK_VIEW_BOX,
} from "@t3tools/shared/brandMark";
import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="Velo"
      height={props.height}
      width={props.height * BRAND_MARK_ASPECT_RATIO}
      viewBox={BRAND_MARK_VIEW_BOX}
    >
      <ThemedPath
        d={BRAND_MARK_PATH}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
