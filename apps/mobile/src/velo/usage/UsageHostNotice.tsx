import type { UsageHostChoice } from "@t3tools/contracts";
import { T, Var } from "gt-react-native";
import { AppText as Text } from "../../components/ui/AppText";

export function UsageHostNotice({
  choice,
  reason,
}: {
  readonly choice: UsageHostChoice | null;
  readonly reason: "unreachable" | "stale" | null;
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
          Usage host <Var>{mac}</Var> has no gathered snapshot yet. Direct readings are shown.
        </T>
      ) : (
        <T>
          Preferred usage host: <Var>{mac}</Var>
        </T>
      )}
    </Text>
  );
}
