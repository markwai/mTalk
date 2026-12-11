import { validWorkstreamName } from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";
import { useWorkstreamMoves } from "./operations";
import { useWorkstreams } from "./state";

export type WorkstreamOrganizeProps = StaticScreenProps<{
  readonly threads: ReadonlyArray<{ readonly environmentId: string; readonly threadId: string }>;
  readonly currentName?: string;
  readonly suggestedName?: string;
}>;

export function WorkstreamOrganizeSheet(props: WorkstreamOrganizeProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { colors } = useControlTheme();
  const data = useWorkstreams();
  const moveThreads = useWorkstreamMoves();
  const [newName, setNewName] = useState(props.route.params.suggestedName ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refs = props.route.params.threads.map((t) => {
    const environmentId = EnvironmentId.make(t.environmentId);
    const threadId = ThreadId.make(t.threadId);
    const shell = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId)),
    );
    return {
      environmentId,
      threadId,
      tags: shell?.source.tags ?? [],
    };
  });

  const applyMove = async (target: string | null | undefined) => {
    if (busy || refs.length === 0) return;
    if (typeof target === "string" && !validWorkstreamName(target)) return;
    setBusy(true);
    setError(null);
    const failed = await moveThreads(refs, target);
    setBusy(false);
    if (failed.length > 0) {
      setError(
        gt`Could not update some threads. Check that their Mac is online and allows changes.`,
      );
      return;
    }
    navigation.goBack();
  };

  const trimmedNew = newName.trim();
  const invalidNewName = trimmedNew.length > 0 && !validWorkstreamName(trimmedNew);
  const matchesSettled =
    trimmedNew.length > 0 &&
    data.workstreams.some((w) => w.section === "settled" && w.name === trimmedNew);
  const canCreate = !busy && validWorkstreamName(trimmedNew);
  const existingNames = data.workstreams
    .filter((w) => w.section !== "settled" || w.name === props.route.params.currentName)
    .map((w) => w.name);

  return (
    <View className="flex-1 bg-screen">
      <SheetHeader
        title={gt`Move to workstream`}
        subtitle={
          refs.length > 1
            ? gt`${plural(
                { count: refs.length },
                {
                  one: part`${{ count: refs.length }} thread`,
                  other: part`${{ count: refs.length }} threads`,
                },
              )}`
            : undefined
        }
        onClose={() => navigation.goBack()}
        dismissDisabled={busy}
      />
      <SheetScrollView
        contentContainerClassName="gap-4 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {error ? (
          <Text textRole="footnote" className="text-danger-foreground">
            {error}
          </Text>
        ) : null}

        <View className="gap-2">
          <Text
            textRole="caption"
            className="px-1 font-t3-bold uppercase tracking-wider text-foreground-muted"
          >
            {gt`New workstream`}
          </Text>
          <View className="flex-row items-center gap-2">
            <TextInput
              value={newName}
              onChangeText={setNewName}
              placeholder={gt`Name a workstream (max 60 chars)`}
              placeholderTextColor={colors["--color-foreground-muted"]}
              editable={!busy}
              maxLength={60}
              returnKeyType="done"
              onSubmitEditing={() => {
                if (canCreate) void applyMove(trimmedNew);
              }}
              className="flex-1 rounded-xl border border-border bg-card px-3.5 py-2.5 text-base text-foreground"
            />
            <Button
              label={gt`Move`}
              disabled={!canCreate}
              loading={busy}
              onPress={() => void applyMove(trimmedNew)}
            />
          </View>
          {invalidNewName ? (
            <Text textRole="caption" className="px-1 text-danger-foreground">
              {gt`Use 1–60 characters, with no line breaks or / \\ ? # %. The names "-", "ungrouped", "." and ".." are reserved.`}
            </Text>
          ) : matchesSettled ? (
            <Text textRole="caption" className="px-1 text-foreground-muted">
              {gt`Matches a settled workstream. Moving adds this thread to it.`}
            </Text>
          ) : null}
        </View>

        {existingNames.length > 0 ? (
          <View className="gap-1.5">
            <Text
              textRole="caption"
              className="px-1 font-t3-bold uppercase tracking-wider text-foreground-muted"
            >
              {gt`Existing workstreams`}
            </Text>
            <View className="overflow-hidden rounded-2xl border border-border bg-card">
              {existingNames.map((name, idx) => {
                const isCurrent = name === props.route.params.currentName;
                return (
                  <Pressable
                    key={name}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isCurrent }}
                    disabled={busy || isCurrent}
                    onPress={() => void applyMove(name)}
                    className={`min-h-[44px] flex-row items-center justify-between px-4 py-3 ${
                      isCurrent ? "" : "active:opacity-70"
                    } ${idx > 0 ? "border-t border-border/60" : ""}`}
                  >
                    <Text
                      textRole="body"
                      numberOfLines={1}
                      className="min-w-0 flex-1 text-foreground"
                    >
                      {name}
                    </Text>
                    {isCurrent ? (
                      <SymbolView name="checkmark" size={15} tintColorClassName="accent-primary" />
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        <View className="gap-1.5">
          <Text
            textRole="caption"
            className="px-1 font-t3-bold uppercase tracking-wider text-foreground-muted"
          >
            {gt`Other`}
          </Text>
          <View className="overflow-hidden rounded-2xl border border-border bg-card">
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void applyMove(null)}
              className="min-h-[44px] flex-row items-center justify-between px-4 py-3 active:opacity-70"
            >
              <View className="min-w-0 flex-1">
                <Text textRole="body" className="text-foreground">
                  {gt`Keep out of workstreams`}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Leave ungrouped and don't auto-place.`}
                </Text>
              </View>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void applyMove(undefined)}
              className="min-h-[44px] flex-row items-center justify-between border-t border-border/60 px-4 py-3 active:opacity-70"
            >
              <View className="min-w-0 flex-1">
                <Text textRole="body" className="text-foreground">
                  {gt`Let rules place it`}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {gt`Clear manual choice so automatic sorting can place it again.`}
                </Text>
              </View>
            </Pressable>
          </View>
        </View>
      </SheetScrollView>
    </View>
  );
}
