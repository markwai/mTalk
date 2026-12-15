import { useAtomValue } from "@effect/atom-react";
import { createNewTaskDraft } from "../../state/use-composer-drafts";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  manualCandidates,
  manualSelection,
  readWorkstreamTag,
  threadKey,
  validWorkstreamName,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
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
import { useWorkstreamMoves, useWorkstreamSuggestionSettle } from "./operations";
import { operableEnvironmentIdsAtom, useWorkstreams } from "./state";

export type WorkstreamOrganizeProps = StaticScreenProps<{
  readonly threads: ReadonlyArray<{ readonly environmentId: string; readonly threadId: string }>;
  readonly creating?: boolean;
  readonly currentName?: string;
  readonly suggestedName?: string;
  readonly suggestion?: { readonly id: string; readonly name: string };
}>;

export function WorkstreamOrganizeSheet(props: WorkstreamOrganizeProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { colors } = useControlTheme();
  const data = useWorkstreams();
  const moveThreads = useWorkstreamMoves();
  const settleSuggestion = useWorkstreamSuggestionSettle();
  const suggestion = props.route.params.suggestion;
  const creating = props.route.params.creating;
  const [query, setQuery] = useState("");
  const machines = useAtomValue(operableEnvironmentIdsAtom);
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const [newName, setNewName] = useState(props.route.params.suggestedName ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refs = creating
    ? manualCandidates(data.threads)
    : props.route.params.threads.map((t) => {
        const environmentId = EnvironmentId.make(t.environmentId);
        const threadId = ThreadId.make(t.threadId);
        const shell = appAtomRegistry.get(
          environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId)),
        );
        return {
          environmentId,
          threadId,
          title: shell?.title ?? String(threadId),
          project: "",
          branch: null,
          tags: shell?.source.tags ?? [],
          settledAt: shell?.settledAt,
        };
      });
  const [selected, setSelected] = useState(
    () => new Map(creating ? [] : refs.map((ref) => [threadKey(ref), ref] as const)),
  );
  const selection = creating
    ? manualSelection(selected, refs, (ref) => machines.includes(ref.environmentId))
    : null;
  const [limit, setLimit] = useState(50);
  const filtered = refs.filter(
    (ref) =>
      !selection?.unavailable.has(threadKey(ref)) &&
      `${ref.title} ${ref.project} ${ref.branch ?? ""}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const rows = selection
    ? [...selection.unavailable.values(), ...filtered.slice(0, limit)]
    : filtered;
  const activeRefs =
    selection?.moving ?? (suggestion ? refs.filter((ref) => selected.has(threadKey(ref))) : refs);

  const applyMove = async (target: string | null | undefined) => {
    if (busy || activeRefs.length === 0) return;
    if (typeof target === "string" && !validWorkstreamName(target)) return;
    setBusy(true);
    setError(null);
    const failed = await moveThreads(activeRefs, target);
    if (failed.length > 0) {
      setBusy(false);
      setError(
        gt`Could not update some threads. Check that their Mac is online and allows changes.`,
      );
      return;
    }
    if (suggestion && typeof target === "string") {
      await settleSuggestion({ id: suggestion.id, name: suggestion.name, threads: refs }, target);
    }
    setBusy(false);
    navigation.goBack();
  };

  const trimmedNew = newName.trim();
  const invalidNewName = trimmedNew.length > 0 && !validWorkstreamName(trimmedNew);
  const matchesSettled =
    trimmedNew.length > 0 &&
    data.workstreams.some((w) => w.section === "settled" && w.name === trimmedNew);
  const draft = selection?.draft;
  const canCreate =
    !busy &&
    (draft ? machines.length > 0 : activeRefs.length > 0) &&
    validWorkstreamName(trimmedNew);
  const create = async () => {
    if (!canCreate) return;
    if (!draft) return applyMove(trimmedNew);
    const environmentId = machines[0];
    if (!environmentId) return;
    setBusy(true);
    const opened = await openScratch({ environmentId, input: {} });
    setBusy(false);
    if (opened._tag !== "Success") {
      setError(gt`Could not open a scratch project on the connected Mac. Try again.`);
      return;
    }
    const projectId = opened.value.id;
    const draftId = createNewTaskDraft({ environmentId, projectId, workstreamName: trimmedNew });
    navigation.dispatch(
      StackActions.replace("Thread", {
        draft: { draftId, environmentId, projectId },
      }),
    );
  };
  const existingNames = data.workstreams
    .filter((w) => w.section !== "settled" || w.name === props.route.params.currentName)
    .map((w) => w.name);

  return (
    <View className="flex-1 bg-screen">
      <SheetHeader
        title={creating ? gt`Create workstream` : gt`Move to workstream`}
        subtitle={
          !creating && refs.length > 1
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

        {creating ? (
          <View className="gap-2">
            <Text
              textRole="footnote"
              className="text-foreground-muted"
            >{gt`Choose related threads or start a draft. Settled threads stay settled.`}</Text>
            {refs.length > 0 ? (
              <TextInput
                accessibilityLabel={gt`Search threads`}
                placeholder={gt`Search threads`}
                value={query}
                onChangeText={(text) => {
                  setQuery(text);
                  setLimit(50);
                }}
                className="rounded-xl border border-border bg-card p-3 text-foreground"
              />
            ) : null}
          </View>
        ) : null}
        {(suggestion || creating) && (refs.length > 0 || selected.size > 0) ? (
          <View className="gap-1.5">
            <Text
              textRole="caption"
              className="px-1 font-t3-bold uppercase tracking-wider text-foreground-muted"
            >
              {creating ? gt`Selected · ${{ count: selected.size }}` : gt`Threads`}
            </Text>
            <View className="overflow-hidden rounded-2xl border border-border bg-card">
              {rows.map((ref, idx) => {
                const key = threadKey(ref);
                const checked = selected.has(key);
                const label = selection?.unavailable.has(key)
                  ? `${gt`Unavailable`} · ${ref.title}`
                  : ref.title;
                return (
                  <Pressable
                    key={key}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked, disabled: busy }}
                    accessibilityLabel={label}
                    disabled={busy}
                    onPress={() =>
                      setSelected((current) => {
                        const next = new Map(current);
                        if (next.has(key)) next.delete(key);
                        else next.set(key, ref);
                        return next;
                      })
                    }
                    className={`min-h-[44px] flex-row items-center gap-3 px-4 py-3 active:opacity-70 ${
                      idx > 0 ? "border-t border-border/60" : ""
                    }`}
                  >
                    <SymbolView
                      name={checked ? "checkmark.circle.fill" : "circle"}
                      size={20}
                      tintColorClassName={checked ? "accent-primary" : "accent-icon-muted"}
                    />
                    <Text
                      textRole="body"
                      numberOfLines={2}
                      className="min-w-0 flex-1 text-foreground"
                    >
                      {label}
                      {ref.settledAt ? ` · ${gt`Settled`}` : ""}
                      {typeof readWorkstreamTag(ref.tags) === "string"
                        ? ` · ${readWorkstreamTag(ref.tags)}`
                        : ""}
                    </Text>
                  </Pressable>
                );
              })}
              {creating && filtered.length > limit ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setLimit((n) => n + 50)}
                  className="p-3"
                >
                  <Text textRole="footnote" className="text-foreground">{gt`Show more`}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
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
                if (canCreate) void create();
              }}
              className="flex-1 rounded-xl border border-border bg-card px-3.5 py-2.5 text-base text-foreground"
            />
            <Button
              label={draft ? gt`Start a draft` : creating ? gt`Create workstream` : gt`Move`}
              disabled={!canCreate}
              loading={busy}
              onPress={() => void create()}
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
                    accessibilityState={{
                      selected: isCurrent,
                      disabled: busy || isCurrent || activeRefs.length === 0,
                    }}
                    disabled={busy || isCurrent || activeRefs.length === 0}
                    onPress={() => void applyMove(name)}
                    className={`min-h-[44px] flex-row items-center justify-between px-4 py-3 ${
                      busy || isCurrent || activeRefs.length === 0
                        ? "opacity-50"
                        : "active:opacity-70"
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

        {!suggestion && !creating ? (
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
        ) : null}
      </SheetScrollView>
    </View>
  );
}
