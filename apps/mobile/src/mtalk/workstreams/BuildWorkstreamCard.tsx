import { useAtomValue } from "@effect/atom-react";
import {
  dictionary,
  snapshotMember,
  snapshotPrs,
  workstreamGoal,
} from "@t3tools/client-runtime/mtalk/workstreamModel";
import {
  readWorkstreamTag,
  threadKey,
  validWorkstreamName,
} from "@t3tools/client-runtime/mtalk/workstreams";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentProjects } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  buildProjectKey,
  buildWorkstreamCandidates,
  canCommitBuildPlan,
  MAX_SNAPSHOT_MEMBERS,
  resolveBuildModelSelection,
  resolveBuildProjectKey,
} from "./logic";
import { syncWorkstreamGoals, useWorkstreamMoves } from "./operations";
import {
  isWorkstreamsEnabled,
  operableEnvironmentIdsAtom,
  updateWorkstreamStore,
  useWorkstreams,
  workstreamBuildDraftAtom,
  workstreamBuildPromptAtom,
  workstreamCommands,
  workstreamStoreAtom,
  workstreamsDataAtom,
  type BuildWorkstreamDraft,
} from "./state";
import { refreshWorkstreamReader } from "./WorkstreamReader";

const toggleSet = <A,>(set: ReadonlySet<A>, value: A): ReadonlySet<A> => {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
};

/** Counts plan requests and what closes them, so only an answer still wanted becomes the plan. */
let planRequests = 0;
const nextPlanRequest = () => {
  planRequests += 1;
  return planRequests;
};
const newestPlanRequest = () => planRequests;

export function BuildWorkstreamCard() {
  const gt = useGT();
  const { colors } = useControlTheme();
  const data = useWorkstreams();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const operableIds = useAtomValue(operableEnvironmentIdsAtom);
  const draft = useAtomValue(workstreamBuildDraftAtom);
  const promptText = useAtomValue(workstreamBuildPromptAtom);
  const planCmd = useAtomCommand(workstreamCommands.build, { reportFailure: false });
  const snapshotCmd = useAtomCommand(workstreamCommands.snapshot, { reportFailure: false });
  const sendCmd = useAtomCommand(workstreamCommands.send, { reportFailure: false });
  const move = useWorkstreamMoves();
  const [planning, setPlanning] = useState(false);
  const [planFailed, setPlanFailed] = useState(false);

  const organizer = data.organizer;
  const organizerOperable = organizer !== null && operableIds.includes(organizer);
  const ready = data.organizerStatus?.state === "ready";

  // Keep an existing plan on screen (with Discard) even if the organizer model temporarily pauses.
  if (!organizer || !organizerOperable || (!draft && !ready)) return null;

  const setDraft = (next: BuildWorkstreamDraft | null) => {
    appAtomRegistry.set(workstreamBuildDraftAtom, next);
  };
  const setPromptText = (value: string) => {
    appAtomRegistry.set(workstreamBuildPromptAtom, value);
  };

  const operableSet = new Set(operableIds);
  const available = projects.filter((p) => operableSet.has(p.environmentId) && !p.isScratch);
  const project = available.find((p) => buildProjectKey(p) === draft?.projectKey) ?? null;

  const machineLabel = (environmentId: EnvironmentId) =>
    data.environments.presentationById.get(environmentId)?.entry.target.label ??
    gt`Unknown machine`;

  const modelSelection = resolveBuildModelSelection({
    project: draft ? project : null,
    threads: data.threads,
    shells: data.shells,
  });

  const ask = async () => {
    const trimmed = promptText.trim();
    if (!trimmed) return;
    const request = nextPlanRequest();
    setPlanning(true);
    setPlanFailed(false);

    // Refresh stored goal lines from the organizer before planning so recently labeled threads are included.
    await syncWorkstreamGoals(true);

    const postSyncStore = appAtomRegistry.get(workstreamStoreAtom);
    const postSyncOperable = appAtomRegistry.get(operableEnvironmentIdsAtom);
    if (
      !canCommitBuildPlan({
        enabled: isWorkstreamsEnabled(),
        expectedOrganizer: organizer,
        liveOrganizer: postSyncStore.organizer,
        operableIds: postSyncOperable,
        request,
        newestRequest: newestPlanRequest(),
      })
    ) {
      if (request === newestPlanRequest()) setPlanning(false);
      return;
    }

    const liveData = appAtomRegistry.get(workstreamsDataAtom);
    const candidates = buildWorkstreamCandidates({
      threads: liveData.threads,
      goalLines: postSyncStore.goalLines,
    });

    const result = await planCmd({
      environmentId: organizer,
      input: {
        text: trimmed,
        threads: candidates.map((t) => {
          const current = readWorkstreamTag(t.tags);
          return {
            environmentId: t.environmentId,
            threadId: t.threadId,
            goal: postSyncStore.goalLines.get(threadKey(t))!.goal,
            project: t.project,
            ...(typeof current === "string" ? { workstream: current } : {}),
          };
        }),
        existing: liveData.workstreams
          .filter((w) => w.section !== "settled")
          .slice(0, 200)
          .map((w) => ({
            name: w.name,
            goal: workstreamGoal(postSyncStore.goals, postSyncStore.briefs, w.name) ?? "",
          })),
      },
    });
    if (request !== newestPlanRequest()) return;
    setPlanning(false);

    const postPlanStore = appAtomRegistry.get(workstreamStoreAtom);
    const postPlanOperable = appAtomRegistry.get(operableEnvironmentIdsAtom);
    if (
      !canCommitBuildPlan({
        enabled: isWorkstreamsEnabled(),
        expectedOrganizer: organizer,
        liveOrganizer: postPlanStore.organizer,
        operableIds: postPlanOperable,
        request,
        newestRequest: newestPlanRequest(),
      })
    ) {
      return;
    }

    const standing = appAtomRegistry.get(workstreamBuildDraftAtom);
    const made = result._tag === "Success" ? result.value.plan : null;
    if (!made || (made.threads.length === 0 && made.start.length === 0)) {
      void refreshWorkstreamReader();
      setPlanFailed(true);
      return;
    }

    const liveOperable = new Set(postPlanOperable);
    const liveAvailable = appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .filter((p) => liveOperable.has(p.environmentId) && !p.isScratch);
    const projectKey = resolveBuildProjectKey({
      available: liveAvailable,
      gatheredRefs: made.threads,
      shells: appAtomRegistry.get(workstreamsDataAtom).shells,
      previousKey: standing?.projectKey,
    });

    setDraft({
      plan: made,
      name: made.name,
      projectKey,
      gather: new Set(made.threads.map(threadKey)),
      start: new Set(made.start.map((_, index) => index)),
      sendIds: made.start.map(() => uuidv4()),
      state: "planned",
      refusal: "",
    });
  };

  const starting = draft ? draft.plan.start.filter((_, index) => draft.start.has(index)) : [];
  const creating = draft?.state === "creating";
  const attempted = draft !== null && draft.state !== "planned";
  const frozen = planning || attempted;

  const apply = async () => {
    const liveDraft = appAtomRegistry.get(workstreamBuildDraftAtom);
    if (!liveDraft || liveDraft.state === "creating") return;
    if (!isWorkstreamsEnabled()) return;
    const liveStore = appAtomRegistry.get(workstreamStoreAtom);
    const liveOperable = appAtomRegistry.get(operableEnvironmentIdsAtom);
    const activeOrganizer = liveStore.organizer;
    if (!activeOrganizer || !liveOperable.includes(activeOrganizer)) return;
    const name = liveDraft.name.trim();
    if (!validWorkstreamName(name)) return;
    const liveStarting = liveDraft.plan.start.filter((_, index) => liveDraft.start.has(index));
    if (liveStarting.length > 0 && (!project || !modelSelection)) return;

    const settleDraft = (next: Pick<BuildWorkstreamDraft, "state" | "refusal"> | null) => {
      appAtomRegistry.update(workstreamBuildDraftAtom, (current) =>
        current?.plan === liveDraft.plan ? (next ? { ...current, ...next } : null) : current,
      );
    };

    nextPlanRequest();
    settleDraft({ state: "creating", refusal: "" });
    let refusal = "";
    const liveData = appAtomRegistry.get(workstreamsDataAtom);
    const prefs = appAtomRegistry.get(mobilePreferencesAtom);
    const followUpBehavior =
      AsyncResult.isSuccess(prefs) && prefs.value.followUpBehavior === "queue" ? "queue" : "steer";

    const gathered = liveData.threads.filter((t) => liveDraft.gather.has(threadKey(t)));
    const current = liveData.workstreams.find((w) => w.name === name);
    const members = [
      ...(current?.threads ?? []).filter((t) => !liveDraft.gather.has(threadKey(t))),
      ...gathered,
    ];
    const shellOf = (t: { readonly environmentId: string; readonly threadId: string }) =>
      liveData.shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId);

    const saveSnapshot = (machine: EnvironmentId, adoptGoal: boolean) =>
      snapshotCmd({
        environmentId: machine,
        input: {
          name,
          goal: workstreamGoal(liveStore.goals, liveStore.briefs, name) ?? liveDraft.plan.goal,
          members: members.slice(0, MAX_SNAPSHOT_MEMBERS).map((t) =>
            snapshotMember(t, {
              digest: liveStore.digests.find((d) => threadKey(d) === threadKey(t)),
              projectId: shellOf(t)?.projectId ?? null,
              machine: machineLabel(t.environmentId),
              reachable: t.environmentId === machine,
            }),
          ),
          ...(current ? { prs: snapshotPrs(current.lanes) } : {}),
          ...(adoptGoal ? { adoptGoal } : {}),
        },
      });

    let failed = (await move(gathered, name)).length > 0;
    if (!failed) failed = (await saveSnapshot(activeOrganizer, true))._tag !== "Success";
    if (!failed && liveStarting.length > 0 && project) {
      if (project.environmentId !== activeOrganizer) {
        failed = (await saveSnapshot(project.environmentId, false))._tag !== "Success";
      }
      for (const [index, thread] of liveDraft.plan.start.entries()) {
        if (failed || !liveDraft.start.has(index)) continue;
        const sent = await sendCmd({
          environmentId: project.environmentId,
          input: {
            name,
            sendId: liveDraft.sendIds[index]!,
            target: { type: "new" },
            message: { text: thread.prompt, attachments: [] },
            projectId: project.id,
            followUpBehavior,
            ...(modelSelection ? { modelSelection } : {}),
          },
        });
        failed = sent._tag !== "Success" || sent.value.status === "refused";
        if (sent._tag === "Success" && failed) refusal = sent.value.why;
      }
    }

    if (failed) {
      settleDraft({ state: "failed", refusal });
      return;
    }

    updateWorkstreamStore((st) => ({
      goals: st.briefs[name]
        ? st.goals
        : dictionary<string | null>(st.goals, { [name]: st.goals[name] ?? liveDraft.plan.goal }),
    }));
    settleDraft(null);
    setPromptText("");
    void refreshWorkstreamReader();
  };

  const trimmedDraftName = draft?.name.trim() ?? "";
  const invalidDraftName = trimmedDraftName.length > 0 && !validWorkstreamName(trimmedDraftName);
  const canCreate =
    draft !== null &&
    !planning &&
    !creating &&
    validWorkstreamName(trimmedDraftName) &&
    (draft.gather.size > 0 || starting.length > 0) &&
    (starting.length === 0 || (project !== null && modelSelection !== null));

  const projectMenuActions = available.map((p) => {
    const key = buildProjectKey(p);
    return {
      id: key,
      title: `${p.title} · ${machineLabel(p.environmentId)}`,
      state: key === draft?.projectKey ? ("on" as const) : ("off" as const),
    };
  });

  return (
    <View className="gap-3 rounded-2xl border border-border bg-card p-4">
      <Text
        textRole="caption"
        className="font-t3-bold uppercase tracking-wider text-foreground-muted"
      >
        {gt`Build a workstream`}
      </Text>
      <TextInput
        accessibilityLabel={gt`Describe the work`}
        value={promptText}
        onChangeText={setPromptText}
        placeholder={gt`Describe work to gather and carry forward. Existing threads are pulled in and new ones are proposed.`}
        placeholderTextColor={colors["--color-foreground-muted"]}
        editable={!frozen}
        multiline
        maxLength={4000}
        className="min-h-[72px] rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
        style={{ textAlignVertical: "top" }}
      />
      <View className="flex-row flex-wrap items-center gap-2">
        <Button
          size="compact"
          tone="primary"
          disabled={frozen || !ready || !promptText.trim()}
          loading={planning}
          label={planning ? gt`Planning…` : draft ? gt`Plan again` : gt`Plan workstream`}
          onPress={() => void ask()}
        />
        {planFailed ? (
          <Text textRole="caption" className="min-w-0 flex-1 text-danger-foreground">
            {gt`Could not plan this. Try again.`}
          </Text>
        ) : null}
      </View>

      {draft ? (
        <View className="gap-3 rounded-xl border border-dashed border-border bg-screen/60 p-3.5">
          {draft.plan.goal ? (
            <Text textRole="body" className="font-t3-medium text-foreground">
              {draft.plan.goal}
            </Text>
          ) : null}
          <View className="gap-1">
            <TextInput
              accessibilityLabel={gt`Workstream name`}
              value={draft.name}
              onChangeText={(value) => setDraft({ ...draft, name: value })}
              editable={!frozen}
              maxLength={60}
              placeholder={gt`Name a workstream (max 60 chars)`}
              placeholderTextColor={colors["--color-foreground-muted"]}
              className="rounded-xl border border-border bg-card px-3 py-2 text-base text-foreground"
            />
            {invalidDraftName ? (
              <Text textRole="caption" className="px-1 text-danger-foreground">
                {gt`Use 1–60 characters, with no line breaks or / \\ ? # %. The names "-", "ungrouped", "." and ".." are reserved.`}
              </Text>
            ) : null}
          </View>

          {draft.plan.threads.length > 0 ? (
            <View className="gap-1.5">
              <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                {gt`Existing threads to gather`}
              </Text>
              {draft.plan.threads.map((ref) => {
                const key = threadKey(ref);
                const thread = data.threads.find((t) => threadKey(t) === key);
                if (!thread) return null;
                const checked = draft.gather.has(key);
                const currentTag = readWorkstreamTag(thread.tags);
                const title = data.goalLines.get(key)?.goal ?? thread.title;
                return (
                  <Pressable
                    key={key}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked, disabled: frozen }}
                    accessibilityLabel={title}
                    disabled={frozen}
                    onPress={() => setDraft({ ...draft, gather: toggleSet(draft.gather, key) })}
                    className="min-h-[44px] flex-row items-start gap-2.5 py-1.5 active:opacity-70"
                  >
                    <View className="mt-0.5">
                      <SymbolView
                        name={checked ? "checkmark.circle.fill" : "circle"}
                        size={20}
                        tintColorClassName={checked ? "accent-primary" : "accent-icon-muted"}
                      />
                    </View>
                    <View className="min-w-0 flex-1">
                      <Text textRole="footnote" className="text-foreground">
                        {title}
                      </Text>
                      <Text textRole="caption" className="text-foreground-muted">
                        {typeof currentTag === "string"
                          ? gt`Now in ${{ name: currentTag }}`
                          : gt`Ungrouped`}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {draft.plan.start.length > 0 ? (
            <View className="gap-2">
              <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                {gt`New threads to start`}
              </Text>
              {draft.plan.start.map((thread, index) => {
                const checked = draft.start.has(index);
                const heading = thread.title || thread.prompt.split("\n")[0] || gt`New thread`;
                return (
                  <Pressable
                    key={draft.sendIds[index]!}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked, disabled: frozen }}
                    accessibilityLabel={heading}
                    disabled={frozen}
                    onPress={() => setDraft({ ...draft, start: toggleSet(draft.start, index) })}
                    className="min-h-[44px] flex-row items-start gap-2.5 py-1.5 active:opacity-70"
                  >
                    <View className="mt-0.5">
                      <SymbolView
                        name={checked ? "checkmark.circle.fill" : "circle"}
                        size={20}
                        tintColorClassName={checked ? "accent-primary" : "accent-icon-muted"}
                      />
                    </View>
                    <View className="min-w-0 flex-1 gap-0.5">
                      <Text textRole="footnote" className="font-t3-medium text-foreground">
                        {heading}
                      </Text>
                      <Text textRole="caption" className="text-foreground-muted">
                        {thread.prompt}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}

              {starting.length > 0 ? (
                <View className="gap-1.5 pt-1">
                  {available.length > 0 ? (
                    frozen ? (
                      <View
                        accessible
                        accessibilityRole="button"
                        accessibilityLabel={gt`Machine and project`}
                        accessibilityState={{ disabled: true }}
                        className="min-h-[44px] flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2.5 opacity-50"
                      >
                        <Text
                          textRole="footnote"
                          numberOfLines={1}
                          className="min-w-0 flex-1 text-foreground"
                        >
                          {project
                            ? `${project.title} · ${machineLabel(project.environmentId)}${
                                modelSelection ? ` · ${modelSelection.model}` : ""
                              }`
                            : gt`Choose a project`}
                        </Text>
                        <SymbolView
                          name="chevron.down"
                          size={12}
                          tintColorClassName="accent-icon-muted"
                        />
                      </View>
                    ) : (
                      <Menu
                        accessibilityRole="button"
                        accessibilityLabel={gt`Machine and project`}
                        title={gt`Machine and project`}
                        actions={projectMenuActions}
                        onPressAction={({ nativeEvent }) => {
                          setDraft({ ...draft, projectKey: nativeEvent.event });
                        }}
                      >
                        <View className="min-h-[44px] flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2.5">
                          <Text
                            textRole="footnote"
                            numberOfLines={1}
                            className="min-w-0 flex-1 text-foreground"
                          >
                            {project
                              ? `${project.title} · ${machineLabel(project.environmentId)}${
                                  modelSelection ? ` · ${modelSelection.model}` : ""
                                }`
                              : gt`Choose a project`}
                          </Text>
                          <SymbolView
                            name="chevron.down"
                            size={12}
                            tintColorClassName="accent-icon-muted"
                          />
                        </View>
                      </Menu>
                    )
                  ) : (
                    <Text textRole="caption" className="text-foreground-muted">
                      {gt`No operable projects are connected right now.`}
                    </Text>
                  )}
                  {project && !modelSelection ? (
                    <Text textRole="caption" className="text-foreground-muted">
                      {gt`No model is known for this project yet. Pick another project, or start a thread there first.`}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}

          <View className="flex-row flex-wrap items-center gap-2 pt-1">
            <Button
              size="compact"
              tone="primary"
              disabled={!canCreate}
              loading={creating}
              label={
                creating
                  ? gt`Creating…`
                  : gt`${plural(
                      { count: starting.length },
                      {
                        "=0": "Create workstream",
                        one: part`Create and start ${{ count: starting.length }} thread`,
                        other: part`Create and start ${{ count: starting.length }} threads`,
                      },
                    )}`
              }
              onPress={() => void apply()}
            />
            <Button
              size="compact"
              tone="text"
              disabled={planning || creating}
              label={gt`Discard`}
              onPress={() => {
                nextPlanRequest();
                setDraft(null);
              }}
            />
          </View>

          {draft.state === "failed" ? (
            <Text textRole="caption" className="text-danger-foreground">
              {draft.refusal
                ? gt`Some of this did not go through. Create again to finish the rest. ${{ refusal: draft.refusal }}`
                : gt`Some of this did not go through. Create again to finish the rest.`}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
