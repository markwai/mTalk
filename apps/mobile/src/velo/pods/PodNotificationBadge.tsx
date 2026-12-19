import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/**
 * Classic 2000s iOS-style glossy red notification count badge for Pod headings on mobile.
 */
export function PodNotificationCountBadge(props: { readonly count: number }) {
  return (
    <View
      style={{
        minWidth: 19,
        height: 19,
        paddingHorizontal: 5,
        borderRadius: 999,
        backgroundColor: "#E61C17",
        borderWidth: 1.5,
        borderColor: "rgba(255, 255, 255, 0.92)",
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
        shadowColor: "#D70015",
        shadowOffset: { width: 0, height: 1.5 },
        shadowOpacity: 0.45,
        shadowRadius: 3,
        elevation: 3,
      }}
    >
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0,
          left: 2,
          right: 2,
          height: "45%",
          borderRadius: 999,
          backgroundColor: "rgba(255, 255, 255, 0.32)",
        }}
      />
      <Text
        className="text-[11px] font-t3-bold tabular-nums"
        style={{ color: "#FFFFFF", lineHeight: 13 }}
      >
        {props.count}
      </Text>
    </View>
  );
}

/**
 * Classic 2000s iOS-style glossy red dot for unread/needs-you rows in the Pods tab on mobile.
 */
export function PodNotificationDot() {
  return (
    <View
      style={{
        width: 9,
        height: 9,
        borderRadius: 999,
        backgroundColor: "#F0221C",
        borderWidth: 1.25,
        borderColor: "rgba(255, 255, 255, 0.88)",
        overflow: "hidden",
        shadowColor: "#E61C17",
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.5,
        shadowRadius: 2.5,
        elevation: 2,
      }}
    >
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0.5,
          left: 1,
          right: 1,
          height: "42%",
          borderRadius: 999,
          backgroundColor: "rgba(255, 255, 255, 0.42)",
        }}
      />
    </View>
  );
}
