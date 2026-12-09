import type { UsageHostChoice } from "@t3tools/contracts";
import { T, Var } from "gt-react-native";
import { AppText as Text } from "../../components/ui/AppText";

export function UsageHostNotice({
  choice,
  reason,
}: {
  readonly choice: UsageHostChoice | null;
  readonly reason: "unreachable" | "unreadable" | "stale" | null;
}) {
  if (!choice?.environmentId) return null;
  const mac = choice.label ?? choice.environmentId;
  return (
    <Text className="text-xs text-foreground-muted">
      {reason === "unreachable" ? (
        <T>
          Usage host <Var>{mac}</Var> is not connected from this device.
        </T>
      ) : reason === "stale" ? (
        <T>
          Usage host <Var>{mac}</Var> has not checked recently, so newer readings from other Macs
          are shown.
        </T>
      ) : reason === "unreadable" ? (
        <T>
          Usage host <Var>{mac}</Var> has no readable hub accounts.
        </T>
      ) : (
        <T>
          Preferred usage host: <Var>{mac}</Var>
        </T>
      )}
    </Text>
  );
}
