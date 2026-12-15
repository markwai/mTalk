import { useAtomValue } from "@effect/atom-react";
import { usageCardOptions } from "@t3tools/client-runtime/mtalk/usage/card";
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import type { UsageCardSettings } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Switch, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { usageAccountOrderAtom } from "./state";

export function UsageCardControls() {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <View>
      <Button
        label={open ? gt`Close thread cards` : gt`Thread cards`}
        tone="text"
        onPress={() => setOpen(!open)}
      />
      {open ? <CardOptions /> : null}
    </View>
  );
}
function CardOptions() {
  const m = useMessages();
  const gt = useGT();
  const { card, canEditCard, environmentId } = useAtomValue(usageAccountOrderAtom);
  const environments = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!canEditCard || !environmentId)
    return (
      <Text className="text-xs text-foreground-muted">
        <T>Connect to an updated Mac with settings access to edit cards.</T>
      </Text>
    );
  const save = async (next: UsageCardSettings) => {
    setSaving(true);
    const result = await update({ environmentId, input: { patch: { usageCard: next } } });
    setSaving(false);
    setError(usageCommandError(result, m));
  };
  const host = environments.get(environmentId)?.entry.target.label ?? environmentId;
  return (
    <View className="gap-1 rounded-xl bg-grouped-card p-3">
      <Text className="mb-2 text-xs text-foreground-muted">{gt`Saved on ${{ host }}. Hiding a row only changes thread cards.`}</Text>
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {usageCardOptions(environments, card, m).map(
        ({ key, label, child, pin, visible, toggle }) => (
          <View key={key} className="min-h-11 flex-row items-center gap-2">
            <Text
              className={
                child
                  ? "min-w-0 flex-1 ps-4 text-sm text-foreground-muted"
                  : "min-w-0 flex-1 text-base font-t3-medium text-foreground"
              }
            >
              {label}
            </Text>
            {pin ? (
              <Button
                label={pin.selected ? gt`Unpin` : gt`Pin`}
                tone="text"
                disabled={saving}
                onPress={() => void save(pin.next)}
              />
            ) : null}
            <Switch
              accessibilityLabel={label}
              value={visible}
              disabled={saving}
              onValueChange={() => void save(toggle)}
            />
          </View>
        ),
      )}
    </View>
  );
}
