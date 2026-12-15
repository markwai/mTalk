import { hideLeadSetup } from "@t3tools/client-runtime/mtalk/workstreamChatState";
import { dictionary } from "@t3tools/client-runtime/mtalk/workstreamModel";
import {
  groupWorkstreams,
  threadKey,
  validWorkstreamName,
} from "@t3tools/client-runtime/mtalk/workstreams";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
  type ServerSettings,
  type WorkstreamSendReceipt,
  type WorkstreamThread,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const { mockPreferencesAtom, mockPresentationsAtom, mockShellsAtom, mockRunAtomCommand } =
  vi.hoisted(() => ({
    mockPreferencesAtom: { current: null as unknown },
    mockPresentationsAtom: { current: null as unknown },
    mockShellsAtom: { current: null as unknown },
    mockRunAtomCommand: vi.fn(),
  }));

vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    create() {}
    write() {}
    moveSync() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));
vi.mock("gt-react-native", () => ({
  useGT: () => (strings: TemplateStringsArray) => strings.join(""),
}));
vi.mock("../../connection/runtime", () => ({
  connectionAtomRuntime: {},
}));
vi.mock("@t3tools/client-runtime/mtalk/workstreamRpc", () => ({
  createWorkstreamCommands: () => ({
    goals: { __cmd: "goals" },
    suggestions: { __cmd: "suggestions" },
    forget: { __cmd: "forget" },
    briefRead: { __cmd: "briefRead" },
    briefWrite: { __cmd: "briefWrite" },
    rename: { __cmd: "rename" },
    sends: { __cmd: "sends" },
    snapshot: { __cmd: "snapshot" },
    send: { __cmd: "send" },
    build: { __cmd: "build" },
  }),
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: (...args: unknown[]) => {
    const res = mockRunAtomCommand(...args);
    return res !== undefined ? res : Promise.resolve(AsyncResult.initial());
  },
}));
vi.mock("../../lib/uuid", () => ({
  uuidv4: () => "uuid-test",
}));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: { v2: { dispatchCommand: {} } },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: unknown) => (req: unknown) => mockRunAtomCommand(cmd, req),
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ presentationById: new Map(), isReady: true }),
}));
vi.mock("../../state/preferences", async () => {
  const { AsyncResult: AR, Atom: A } = await import("effect/reactivity");
  const atom = A.make(AR.initial());
  mockPreferencesAtom.current = atom;
  return {
    mobilePreferencesAtom: atom,
    saveMobilePreferences: {},
  };
});
vi.mock("../../state/presentation", async () => {
  const { Atom: A } = await import("effect/reactivity");
  const atom = A.make(new Map());
  mockPresentationsAtom.current = atom;
  return {
    environmentPresentations: {
      presentationsAtom: atom,
    },
  };
});
vi.mock("../../state/projects", () => ({
  environmentProjects: {
    projectsAtom: Atom.make([]),
  },
  projectEnvironment: {
    openScratch: {},
  },
}));
vi.mock("../../state/pull-request-observations", () => ({
  pullRequestObservationKey: () => "",
  pullRequestObservationsAtom: Atom.make(new Map()),
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    sessionStateAtom: () => Atom.make(null),
  },
  sessionHasScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/threads", async () => {
  const { Atom: A } = await import("effect/reactivity");
  const atom = A.make([]);
  mockShellsAtom.current = atom;
  return {
    environmentThreadShells: {
      quietThreadShellsAtom: atom,
      hiddenThreadKeysAtom: A.make(new Set<string>()),
      threadShellAtom: () => A.make(undefined),
    },
  };
});

import { READ_SUGGESTIONS_INPUT } from "@t3tools/client-runtime/mtalk/workstreamSuggestions";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  MAX_SNAPSHOT_MEMBERS,
  buildGoalMapData,
  buildProjectKey,
  buildWorkstreamCandidates,
  buildWorkstreamSnapshotMembers,
  canCommitBuildPlan,
  createWorkstreamSyncQueue,
  isExcludedWorkstreamShell,
  mergeWorkstreamReceipts,
  nextWorkstreamWakeupDelayMs,
  providerSyncSignature,
  resolveBuildModelSelection,
  resolveBuildProjectKey,
  resolveWorkstreamMainProjectId,
  shellSyncSignature,
  workstreamPendingSendKey,
} from "./logic";
import {
  composerDraftsAtom,
  createNewTaskDraft,
  getComposerDraftSnapshot,
  setComposerDraftText,
  clearComposerDraft,
  flushComposerDrafts,
} from "../../state/use-composer-drafts";
import { syncWorkstreamGoals, useWorkstreamRename } from "./operations";
import {
  INITIAL_WORKSTREAM_CLIENT_STATE,
  clearPendingWorkstreamTag,
  clearPendingWorkstreamTags,
  editWorkstreamComposerDraft,
  registerPendingWorkstreamTag,
  selectWorkstreamComposerTarget,
  updateWorkstreamComposerDraft,
  updateWorkstreamStore,
  workstreamBuildDraftAtom,
  workstreamBuildPromptAtom,
  workstreamComposerDraftsAtom,
  workstreamComposerTarget,
  workstreamGoalZoomAtom,
  workstreamPendingDraftTagsAtom,
  workstreamsDataAtom,
  workstreamStoreAtom,
  workstreamTargetActionId,
  type WorkstreamComposerDraft,
} from "./state";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const ENV_C = EnvironmentId.make("env-c");
const PROJ_1 = ProjectId.make("proj-1");
const PROJ_2 = ProjectId.make("proj-2");
const PROJ_SCRATCH = ProjectId.make("proj-scratch");

function makeThread(
  overrides: Omit<Partial<WorkstreamThread>, "threadId"> & {
    readonly threadId: string;
    readonly environmentId?: EnvironmentId;
  },
): WorkstreamThread {
  const { threadId, environmentId, ...rest } = overrides;
  return {
    environmentId: environmentId ?? ENV_A,
    threadId: ThreadId.make(threadId),
    title: "Thread",
    project: "mTalk",
    repository: "markwai/mTalk",
    defaultBranch: null,
    branch: null,
    worktreePath: null,
    tags: ["ws:Alpha"],
    personal: false,
    excluded: false,
    movedAway: false,
    scheduled: false,
    settledAt: null,
    updatedAt: "2026-12-10T10:00:00.000Z",
    snoozed: false,
    waiting: false,
    reply: false,
    working: false,
    failed: false,
    interrupted: false,
    plan: false,
    pullRequests: [],
    messageCount: 2,
    latestMessageId: "msg-1",
    finished: false,
    automaticEligible: true,
    ...rest,
  };
}

function makeReceipt(
  overrides: Partial<WorkstreamSendReceipt> & { sendId: string; createdAt: string },
): WorkstreamSendReceipt {
  return {
    sendId: overrides.sendId,
    name: overrides.name ?? "Alpha",
    text: overrides.text ?? "hello",
    attachmentCount: overrides.attachmentCount ?? 0,
    auto: overrides.auto ?? true,
    status: overrides.status ?? "delivered",
    createdAt: overrides.createdAt,
    why: overrides.why ?? "",
    ...(overrides.title ? { title: overrides.title } : {}),
    ...(overrides.environmentId ? { environmentId: overrides.environmentId } : {}),
    ...(overrides.threadId ? { threadId: overrides.threadId } : {}),
  };
}

describe("mobile workstream logic", () => {
  afterEach(() => {
    mockRunAtomCommand.mockReset();
    appAtomRegistry.set(workstreamComposerDraftsAtom, dictionary<WorkstreamComposerDraft>());
    const prefsAtom = mockPreferencesAtom.current as Atom.Writable<unknown, unknown> | null;
    if (prefsAtom) appAtomRegistry.set(prefsAtom, AsyncResult.initial());
    const presAtom = mockPresentationsAtom.current as Atom.Writable<unknown, unknown> | null;
    if (presAtom) appAtomRegistry.set(presAtom, new Map());
    const shellsAtom = mockShellsAtom.current as Atom.Writable<unknown, unknown> | null;
    if (shellsAtom) appAtomRegistry.set(shellsAtom, []);
    appAtomRegistry.set(workstreamStoreAtom, INITIAL_WORKSTREAM_CLIENT_STATE);
  });

  it("retargets parked new threads only when a partial merge succeeds on retry", async () => {
    const rename = useWorkstreamRename();
    const project = { environmentId: ENV_A, projectId: PROJ_1, workstreamName: "Alpha" };
    const parked = createNewTaskDraft(project);
    const discarded = createNewTaskDraft(project);
    const unrelated = createNewTaskDraft({ ...project, workstreamName: "alpha" });
    const presAtom = mockPresentationsAtom.current as Atom.Writable<unknown, unknown>;
    appAtomRegistry.set(
      presAtom,
      new Map([ENV_A, ENV_B].map((id) => [id, { connection: { phase: "connected" } }])),
    );
    mockRunAtomCommand.mockImplementation(async (cmd, req) => ({
      _tag: cmd.__cmd === "rename" && req.environmentId === ENV_B ? "Failure" : "Success",
    }));
    const result = await rename([], { from: "Alpha", to: " Beta ", merge: true, authority: ENV_A });
    expect(result.recordError).toBe(true);
    expect(getComposerDraftSnapshot(parked).project?.workstreamName).toBe("Alpha");
    clearComposerDraft(discarded);
    setComposerDraftText(parked, "still editing");
    const pending = appAtomRegistry.get(workstreamStoreAtom).pendingRename!;
    mockRunAtomCommand.mockResolvedValue({ _tag: "Success" });
    expect((await rename(pending.threads, pending)).recordError).toBe(false);
    expect(getComposerDraftSnapshot(parked).project?.workstreamName).toBe("Beta");
    expect(getComposerDraftSnapshot(parked).text).toBe("still editing");
    expect(getComposerDraftSnapshot(unrelated).project?.workstreamName).toBe("alpha");
    expect(appAtomRegistry.get(composerDraftsAtom)[discarded]).toBeUndefined();
    await flushComposerDrafts();
    appAtomRegistry.set(composerDraftsAtom, {});
  });

  it("moves an unresolved send with its draft, but never merges two unsent messages", async () => {
    const rename = useWorkstreamRename();
    const drafts = () => appAtomRegistry.get(workstreamComposerDraftsAtom);
    const presentations = mockPresentationsAtom.current as Atom.Writable<unknown, unknown>;
    appAtomRegistry.set(presentations, new Map([[ENV_A, { connection: { phase: "connected" } }]]));
    const key = (workstreamName: string) =>
      workstreamPendingSendKey({
        workstreamName,
        machine: ENV_A,
        target: { type: "new" },
        text: "Start work",
      });
    editWorkstreamComposerDraft("Alpha", ENV_A, "Start work");
    selectWorkstreamComposerTarget("Alpha", ENV_A, workstreamTargetActionId(ENV_A, "new"), []);
    updateWorkstreamComposerDraft("Alpha", {
      pendingSend: { key: key("Alpha"), sendId: "lost-response" },
      error: "offline",
    });
    editWorkstreamComposerDraft("Beta", ENV_B, "different");
    const input = { from: "Alpha", to: "Beta", merge: true, authority: ENV_A };
    mockRunAtomCommand.mockResolvedValue({ _tag: "Success" });
    const result = await rename([], input);
    expect(result).toMatchObject({ draftConflict: true });
    expect(mockRunAtomCommand).not.toHaveBeenCalled();
    expect(drafts().Alpha?.text).toBe("Start work");
    expect(drafts().Beta?.text).toBe("different");
    updateWorkstreamComposerDraft("Beta", {
      pendingSend: { key: "other", sendId: "other-response" },
    });
    editWorkstreamComposerDraft("Beta", ENV_B, "");
    updateWorkstreamComposerDraft("Beta", { pendingSend: null }, "stale-response");
    expect((await rename([], input)).draftConflict).toBe(true);
    expect(mockRunAtomCommand).not.toHaveBeenCalled();
    updateWorkstreamComposerDraft("Beta", { pendingSend: null, error: null }, "other-response");
    expect((await rename([], input)).recordError).toBe(false);
    expect(mockRunAtomCommand).toHaveBeenCalled();
    expect(drafts().Alpha).toBeUndefined();
    expect(drafts().Beta).toMatchObject({
      text: "Start work",
      textMachine: ENV_A,
      target: { type: "new" },
      pendingSend: { key: key("Beta"), sendId: "lost-response" },
      error: "offline",
    });
    editWorkstreamComposerDraft("Beta", ENV_A, "edited since sending");
    await rename([], { from: "Beta", to: "Gamma", merge: false });
    expect(drafts().Gamma?.text).toBe("edited since sending");
    expect(drafts().Gamma?.pendingSend).toEqual({ key: key("Gamma"), sendId: "lost-response" });
  });

  it("merges receipts newest-first, deduplicates by sendId, and preserves reference when unchanged", () => {
    const r1 = makeReceipt({ sendId: "s1", createdAt: "2026-12-10T10:00:00.000Z" });
    const r2 = makeReceipt({ sendId: "s2", createdAt: "2026-12-10T10:05:00.000Z" });
    const merged = mergeWorkstreamReceipts([r1], [r2]);
    expect(merged.map((r) => r.sendId)).toEqual(["s2", "s1"]);

    // Identical incoming receipts must return the exact prior array to prevent store write loops.
    const unchanged = mergeWorkstreamReceipts(merged, [
      makeReceipt({ sendId: "s2", createdAt: "2026-12-10T10:05:00.000Z" }),
      makeReceipt({ sendId: "s1", createdAt: "2026-12-10T10:00:00.000Z" }),
    ]);
    expect(unchanged).toBe(merged);
  });

  it("picks the most common member project but limits review drafts to visible PR links on that machine", () => {
    const at = "2026-12-10T10:00:00.000Z";
    const pr = {
      host: "github.com",
      repository: "markwai/mTalk",
      number: 101,
      url: "https://github.com/markwai/mTalk/pull/101",
      source: "created",
      linkedAt: at,
      stack: null,
      snapshot: {
        title: "Failing PR",
        state: "open",
        checksState: "failing",
        headBranch: "feat/one",
        baseBranch: "main",
        isDraft: false,
        updatedAt: at,
        syncedAt: at,
      },
    } as const;
    const t1 = makeThread({ threadId: "t1", settledAt: at, pullRequests: [pr] });
    const t2 = makeThread({
      threadId: "t2",
      pullRequests: [{ ...pr, source: "stack-dismissed" }],
    });
    const t3 = makeThread({ threadId: "t3", environmentId: ENV_A });
    const shells = [
      { environmentId: ENV_A, id: ThreadId.make("t1"), projectId: PROJ_1 },
      { environmentId: ENV_A, id: ThreadId.make("t2"), projectId: PROJ_2 },
      { environmentId: ENV_A, id: ThreadId.make("t3"), projectId: PROJ_2 },
    ];
    const projects = [
      { environmentId: ENV_A, id: PROJ_1 },
      { environmentId: ENV_A, id: PROJ_2 },
      { environmentId: ENV_B, id: PROJ_1 },
      { environmentId: ENV_B, id: PROJ_SCRATCH },
    ];

    const workstream = groupWorkstreams([t2, t3, t1], [], Date.parse(at)).workstreams[0]!;
    const reviewLane = workstream.lanes.find((lane) => lane.nextStep.kind === "follow-up")!;
    expect(reviewLane.linkedThreads).toEqual([t1]);
    const input = { machine: ENV_A, workstream, shells, projects };
    expect(resolveWorkstreamMainProjectId(input)).toBe(PROJ_2);
    expect(resolveWorkstreamMainProjectId({ ...input, machine: ENV_B })).toBeNull();

    const review = { ...input, reviewLane };
    expect(resolveWorkstreamMainProjectId(review)).toBe(PROJ_1);
    expect(resolveWorkstreamMainProjectId({ ...review, machine: ENV_B })).toBeNull();
    const unavailable = projects.filter((p) => p.environmentId !== ENV_A || p.id !== PROJ_1);
    expect(resolveWorkstreamMainProjectId({ ...review, projects: unavailable })).toBeNull();
    expect(
      resolveWorkstreamMainProjectId({
        ...review,
        projects: [...unavailable, { environmentId: ENV_A, id: PROJ_1, archivedAt: at }],
      }),
    ).toBeNull();
  });

  it("bounds snapshot members at 300 and marks only local or peer-linked operable connected Macs reachable", () => {
    const localThread = makeThread({ threadId: "local", environmentId: ENV_A });
    const linkedThread = makeThread({ threadId: "linked", environmentId: ENV_B });
    const unlinkedThread = makeThread({ threadId: "unlinked", environmentId: ENV_C });
    const readOnlyLinked = makeThread({
      threadId: "ro-linked",
      environmentId: ENV_B,
      automaticEligible: false,
    });
    const scheduled = makeThread({ threadId: "sched", environmentId: ENV_A, scheduled: true });

    const members = buildWorkstreamSnapshotMembers({
      workstream: {
        threads: [localThread, linkedThread, unlinkedThread, readOnlyLinked, scheduled],
      },
      machine: ENV_A,
      shells: [],
      digests: [],
      machineLabel: (id) => `Mac-${id}`,
      isConnected: () => true,
      linkedIds: new Set([ENV_B]),
    });

    expect(members.map((m) => [m.threadId, m.reachable])).toEqual([
      [ThreadId.make("local"), true],
      [ThreadId.make("linked"), true],
      [ThreadId.make("unlinked"), false],
      [ThreadId.make("ro-linked"), false],
    ]);

    const manyThreads = Array.from({ length: MAX_SNAPSHOT_MEMBERS + 25 }, (_, i) =>
      makeThread({ threadId: `t-${i}` }),
    );
    const capped = buildWorkstreamSnapshotMembers({
      workstream: { threads: manyThreads },
      machine: ENV_A,
      shells: [],
      digests: [],
      machineLabel: () => "Mac",
      isConnected: () => true,
      linkedIds: new Set(),
    });
    expect(capped).toHaveLength(MAX_SNAPSHOT_MEMBERS);
  });

  it("keeps a draft on its original Mac through edits, stale menu actions and retries", () => {
    const draft = () => appAtomRegistry.get(workstreamComposerDraftsAtom).Alpha!;
    editWorkstreamComposerDraft("Alpha", ENV_A, "private");
    expect(workstreamComposerTarget(draft(), ENV_B)).toBeNull();
    const pendingSend = {
      key: workstreamPendingSendKey({
        workstreamName: "Alpha",
        machine: ENV_A,
        target: draft().target,
        text: draft().text,
      }),
      sendId: "retry",
    };
    updateWorkstreamComposerDraft("Alpha", { pendingSend });
    editWorkstreamComposerDraft("Alpha", ENV_B, "private edit");
    selectWorkstreamComposerTarget("Alpha", ENV_B, workstreamTargetActionId(ENV_A, "new"), []);
    expect(workstreamComposerTarget(draft(), ENV_B)).toBeNull();
    expect(draft().text).toBe("private edit");
    editWorkstreamComposerDraft("Alpha", ENV_B, "private");
    expect(workstreamComposerTarget(draft(), ENV_A)).toEqual({ type: "auto" });
    expect(draft().pendingSend).toEqual(pendingSend);
    editWorkstreamComposerDraft("Alpha", ENV_B, "");
    editWorkstreamComposerDraft("Alpha", ENV_B, "private");
    expect(workstreamComposerTarget(draft(), ENV_A)).toBeNull();
    expect(workstreamComposerTarget(draft(), ENV_B)).toBeNull();
    selectWorkstreamComposerTarget("Alpha", ENV_B, workstreamTargetActionId(ENV_B, "new"), []);
    expect(workstreamComposerTarget(draft(), ENV_B)).toEqual({ type: "new" });
    expect(draft().text).toBe("private");
    const memberA = makeThread({ threadId: "same" });
    const memberB = makeThread({ threadId: "same", environmentId: ENV_B });
    selectWorkstreamComposerTarget("Alpha", ENV_B, `thread:${threadKey(memberA)}`, [memberB]);
    expect(workstreamComposerTarget(draft(), ENV_B)).toEqual({ type: "new" });
    selectWorkstreamComposerTarget("Alpha", ENV_B, `thread:${threadKey(memberB)}`, [memberB]);
    expect(workstreamComposerTarget(draft(), ENV_B)).toEqual({
      type: "thread",
      environmentId: ENV_B,
      threadId: memberB.threadId,
    });
  });

  it("ignores late mobile completions when another Mac owns the retry", () => {
    const name = "Alpha";
    const draft = () => appAtomRegistry.get(workstreamComposerDraftsAtom)[name]!;
    editWorkstreamComposerDraft(name, ENV_A, "keep this message");
    const start = (machine: EnvironmentId, sendId: string) => {
      selectWorkstreamComposerTarget(name, machine, workstreamTargetActionId(machine, "new"), []);
      const key = workstreamPendingSendKey({
        workstreamName: name,
        machine,
        target: draft().target,
        text: draft().text,
      });
      updateWorkstreamComposerDraft(name, { pendingSend: { key, sendId }, error: null });
    };
    start(ENV_A, "first");
    start(ENV_B, "second");
    updateWorkstreamComposerDraft(name, { error: "lost response" }, "second");
    const retry = draft();
    expect(retry.pendingSend?.sendId).toBe("second");
    expect(retry.error).toBe("lost response");
    updateWorkstreamComposerDraft(name, { pendingSend: null, error: null }, "first");
    updateWorkstreamComposerDraft(name, { pendingSend: null, error: "refused" }, "first");
    updateWorkstreamComposerDraft(name, { error: "unreachable" }, "first");
    expect(draft()).toBe(retry);
    updateWorkstreamComposerDraft(name, { pendingSend: null, error: null }, "second");
    expect(draft().pendingSend).toBeNull();
  });

  it("binds an explicit destination before typing and requires a new choice on another Mac", () => {
    for (const type of ["auto", "lead", "new"] as const) {
      const draft = () => appAtomRegistry.get(workstreamComposerDraftsAtom)[type]!;
      selectWorkstreamComposerTarget(type, ENV_A, workstreamTargetActionId(ENV_A, type), []);
      expect(workstreamComposerTarget(draft(), ENV_B)).toBeNull();
      editWorkstreamComposerDraft(type, ENV_B, "written on B");
      expect(workstreamComposerTarget(draft(), ENV_B)).toBeNull();
      expect(workstreamComposerTarget(draft(), ENV_A)).toBeNull();
      selectWorkstreamComposerTarget(type, ENV_B, workstreamTargetActionId(ENV_B, type), []);
      expect(workstreamComposerTarget(draft(), ENV_B)).toEqual({ type });
    }
  });

  it("scopes pending send idempotency keys by workstream and machine", () => {
    const keyA = workstreamPendingSendKey({
      workstreamName: "Alpha",
      machine: ENV_A,
      target: { type: "auto" },
      text: "yes",
    });
    const keyB = workstreamPendingSendKey({
      workstreamName: "Beta",
      machine: ENV_A,
      target: { type: "auto" },
      text: "yes",
    });
    const keyOtherMac = workstreamPendingSendKey({
      workstreamName: "Alpha",
      machine: ENV_B,
      target: { type: "auto" },
      text: "yes",
    });
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyOtherMac);
  });

  it("refreshes organizer status on model, billing and quota changes but ignores routine probes", () => {
    const checkedAt = "2026-12-10T10:00:00Z";
    const later = "2026-12-10T11:00:00Z";
    const model = { slug: "gpt-5.4-mini", name: "Mini", isCustom: false, capabilities: null };
    const window = { id: "primary", kind: "session" as const, label: "Plan", usedPercent: 5 };
    const limits = { checkedAt, windows: [window] };
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated", type: "chatgpt" },
      checkedAt,
      version: null,
      models: [model],
      usageLimits: limits,
      slashCommands: [],
      skills: [],
    };
    const key = (patch: Partial<ServerProvider>, settings: Partial<ServerSettings> = {}) =>
      providerSyncSignature([{ ...provider, ...patch }], {
        ...DEFAULT_SERVER_SETTINGS,
        ...settings,
      });
    const before = key({});
    expect(key({ checkedAt: later, usageLimits: { ...limits, checkedAt: later } })).toBe(before);
    expect(key({ usageLimits: { ...limits, windows: [{ ...window, usedPercent: 6 }] } })).toBe(
      before,
    );
    const full = { ...window, usedPercent: 100 };
    const exhausted = key({ usageLimits: { ...limits, windows: [full] } });
    expect(exhausted).not.toBe(before);
    expect(key({ usageLimits: { ...limits, windows: [{ ...full, resetsAt: later }] } })).not.toBe(
      exhausted,
    );
    expect(key({ usageLimits: { ...limits, windows: [] } })).not.toBe(before);
    expect(key({ models: [{ ...model, slug: "gpt-5.4" }] })).not.toBe(before);
    expect(key({ models: [{ ...model, isCustom: true }] })).not.toBe(before);
    expect(key({ modelsRetained: true })).not.toBe(before);
    expect(key({ auth: { ...provider.auth, endpoint: "https://example.com" } })).not.toBe(before);
    expect(
      key(
        {},
        {
          providerModelPreferences: {
            [provider.instanceId]: { hiddenModels: [model.slug], modelOrder: [] },
          },
        },
      ),
    ).not.toBe(before);
    expect(
      key(
        {},
        {
          usagePriceOverrides: {
            [model.slug]: { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
          },
        },
      ),
    ).not.toBe(before);
  });

  it("excludes lead, archived, delegated, subagent, sidechat, and workflow shells and invalidates signatures on turn completion", () => {
    const baseShell = {
      environmentId: ENV_A,
      id: ThreadId.make("t1"),
      title: "Fix bug",
      archivedAt: null,
      deletedAt: null,
      delegatedFrom: null,
      workflowRun: null,
      handoff: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("t1"),
      },
      settledAt: null,
      hasActionableProposedPlan: false,
      latestUserAuthoredMessageAt: "2026-12-10T10:00:00.000Z",
      latestUserMessageAt: "2026-12-10T10:00:00.000Z",
      latestRun: { status: "running", completedAt: null },
      source: { tags: ["ws:Alpha"], pendingRuntimeRequest: null },
    } as unknown as EnvironmentThreadShell;

    expect(isExcludedWorkstreamShell(baseShell)).toBe(false);
    expect(
      isExcludedWorkstreamShell({
        ...baseShell,
        source: { ...baseShell.source, tags: ["ws-lead:Alpha"] },
      } as unknown as EnvironmentThreadShell),
    ).toBe(true);
    expect(
      isExcludedWorkstreamShell({
        ...baseShell,
        lineage: {
          parentThreadId: ThreadId.make("p"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("p"),
        },
      } as unknown as EnvironmentThreadShell),
    ).toBe(true);
    expect(
      isExcludedWorkstreamShell({
        ...baseShell,
        lineage: {
          parentThreadId: ThreadId.make("p"),
          relationshipToParent: "fork",
          rootThreadId: ThreadId.make("p"),
          sideChat: true,
        },
      } as unknown as EnvironmentThreadShell),
    ).toBe(true);
    expect(
      isExcludedWorkstreamShell({
        ...baseShell,
        workflowRun: { id: "wf-1" },
      } as unknown as EnvironmentThreadShell),
    ).toBe(true);

    const before = shellSyncSignature(baseShell);
    const after = shellSyncSignature({
      ...baseShell,
      latestRun: { status: "completed", completedAt: "2026-12-10T10:02:00.000Z" },
    } as unknown as EnvironmentThreadShell);
    expect(after).not.toBe(before);
  });

  it("keeps real workstreamsDataAtom stable across receipt, brief, and composer draft writes", () => {
    const unmount = appAtomRegistry.mount(workstreamsDataAtom);
    const first = appAtomRegistry.get(workstreamsDataAtom);

    updateWorkstreamStore((s) => ({
      sendsByWorkstream: dictionary<readonly WorkstreamSendReceipt[]>(s.sendsByWorkstream, {
        Alpha: [makeReceipt({ sendId: "s1", createdAt: "2026-12-10T10:00:00.000Z" })],
      }),
      goals: dictionary<string | null>(s.goals, { Alpha: "Ship iOS workstreams" }),
    }));
    editWorkstreamComposerDraft("Alpha", ENV_A, "Draft reply");

    const second = appAtomRegistry.get(workstreamsDataAtom);
    expect(second).toBe(first);
    unmount();
    appAtomRegistry.set(workstreamStoreAtom, INITIAL_WORKSTREAM_CLIENT_STATE);
  });

  it("queues overlapping ordinary and forced sync triggers and awaits the queued pass", async () => {
    const calls: boolean[] = [];
    let releaseFirst: (() => void) | null = null;
    const queue = createWorkstreamSyncQueue(async (force) => {
      calls.push(force);
      if (calls.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    });

    const firstRun = queue.trigger(false);
    // An ordinary trigger arriving during an active sync must queue a second pass and await it.
    let secondSettled = false;
    const overlappingRun = queue.trigger(false).then(() => {
      secondSettled = true;
    });
    await Promise.resolve();
    expect(calls).toEqual([false]);
    expect(secondSettled).toBe(false);
    releaseFirst!();
    await Promise.all([firstRun, overlappingRun]);
    expect(secondSettled).toBe(true);
    expect(calls).toEqual([false, false]);

    // A forced trigger arriving during an active sync must elevate the queued pass to force=true.
    calls.length = 0;
    const secondRun = queue.trigger(false);
    const forcedRun = queue.trigger(true);
    releaseFirst!();
    await Promise.all([secondRun, forcedRun]);
    expect(calls).toEqual([false, true]);
  });

  it("schedules only strictly future wakeups and ignores expired retry or unconsumed recheck entries", () => {
    const now = 1_000_000;
    expect(nextWorkstreamWakeupDelayMs(new Map(), new Map(), now)).toBeNull();
    // Expired retryAt and past/unconsumed briefRechecks must return null (never 0 -> 250ms loop).
    expect(
      nextWorkstreamWakeupDelayMs(
        new Map([["archived", { remaining: 1, nextAt: 0 }]]),
        new Map([
          ["d:env-a", now - 10_000],
          ["b:env-a", now],
        ]),
        now,
      ),
    ).toBeNull();
    // Overdue recheck blocked by a future backoff schedules at the backoff deadline.
    expect(
      nextWorkstreamWakeupDelayMs(
        new Map([["alpha", { remaining: 3, nextAt: now - 1_000 }]]),
        new Map([["b:env-a", now + 300_000]]),
        now,
      ),
    ).toBe(300_000);
    expect(
      nextWorkstreamWakeupDelayMs(
        new Map([
          ["done", { remaining: 0, nextAt: now + 1_000 }],
          ["alpha", { remaining: 3, nextAt: now + 30_000 }],
        ]),
        new Map([["d:env-a", now + 60_000]]),
        now,
      ),
    ).toBe(30_000);
  });

  it("tombstones cleared pending draft tags, runs atomic preference transforms, and skips no-op clears", () => {
    const prefsAtom = mockPreferencesAtom.current as Atom.Writable<unknown, unknown>;
    const t1 = ThreadId.make("draft-t1");
    const t2 = ThreadId.make("draft-t2");
    const t3 = ThreadId.make("draft-t3");
    const k1 = threadKey({ environmentId: ENV_A, threadId: t1 });
    const k2 = threadKey({ environmentId: ENV_A, threadId: t2 });
    const k3 = threadKey({ environmentId: ENV_A, threadId: t3 });
    const savedList = [
      { environmentId: String(ENV_A), threadId: String(t1), workstreamName: "Alpha" },
      { environmentId: String(ENV_A), threadId: String(t2), workstreamName: "Alpha" },
    ];
    appAtomRegistry.set(prefsAtom, AsyncResult.success({ workstreamPendingDraftTags: savedList }));

    // Clearing unrelated keys after hydration must not write preferences or add tombstones.
    clearPendingWorkstreamTags([k3]);
    expect(mockRunAtomCommand).not.toHaveBeenCalled();

    // Register deduplicates and updates via transform against stored preferences.
    registerPendingWorkstreamTag(ENV_A, t1, "Beta");
    const regUpdate = mockRunAtomCommand.mock.calls.at(-1)?.[2] as {
      transform: (current: { workstreamPendingDraftTags?: typeof savedList }) => {
        workstreamPendingDraftTags?: typeof savedList;
      };
    };
    expect(regUpdate.transform({ workstreamPendingDraftTags: savedList })).toEqual({
      workstreamPendingDraftTags: [
        { environmentId: String(ENV_A), threadId: String(t2), workstreamName: "Alpha" },
        { environmentId: String(ENV_A), threadId: String(t1), workstreamName: "Beta" },
      ],
    });

    // Consecutive clears must not resurrect k1 even while persisted preferences still list both.
    mockRunAtomCommand.mockClear();
    clearPendingWorkstreamTag(k1);
    expect(Object.keys(appAtomRegistry.get(workstreamPendingDraftTagsAtom))).toEqual([k2]);
    const clearUpdate = mockRunAtomCommand.mock.calls.at(-1)?.[2] as {
      transform: (current: { workstreamPendingDraftTags?: typeof savedList }) => {
        workstreamPendingDraftTags?: typeof savedList;
      };
    };
    expect(clearUpdate.transform({ workstreamPendingDraftTags: savedList })).toEqual({
      workstreamPendingDraftTags: [
        { environmentId: String(ENV_A), threadId: String(t2), workstreamName: "Alpha" },
      ],
    });

    clearPendingWorkstreamTag(k2);
    expect(Object.keys(appAtomRegistry.get(workstreamPendingDraftTagsAtom))).toEqual([]);
  });

  it("assigns inactive section to quiet workstreams, exposes linkedThreads on multi-PR lanes, and rejects reserved rename targets", () => {
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const quiet = makeThread({
      threadId: "quiet-1",
      updatedAt: "2026-12-05T10:00:00.000Z",
      tags: ["ws:Quiet"],
    });
    const grouped = groupWorkstreams([quiet], [], now);
    expect(grouped.workstreams[0]?.section).toBe("inactive");

    const multiPrThread = makeThread({
      threadId: "multi-pr",
      tags: ["ws:Multi"],
      pullRequests: [
        {
          host: "github.com",
          repository: "markwai/mTalk",
          number: 101,
          url: "https://github.com/markwai/mTalk/pull/101",
          source: "created",
          linkedAt: "2026-12-10T10:00:00.000Z",
          stack: null,
          snapshot: {
            title: "First PR",
            state: "open",
            headBranch: "feat/one",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-12-10T10:00:00.000Z",
            syncedAt: "2026-12-10T10:00:00.000Z",
          },
        },
        {
          host: "github.com",
          repository: "markwai/mTalk",
          number: 102,
          url: "https://github.com/markwai/mTalk/pull/102",
          source: "created",
          linkedAt: "2026-12-10T10:00:00.000Z",
          stack: null,
          snapshot: {
            title: "Second PR",
            state: "open",
            headBranch: "feat/two",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-12-10T10:00:00.000Z",
            syncedAt: "2026-12-10T10:00:00.000Z",
          },
        },
      ],
    });
    const multiGrouped = groupWorkstreams([multiPrThread], [], now);
    const lanes = multiGrouped.workstreams[0]?.lanes ?? [];
    expect(lanes).toHaveLength(2);
    expect(lanes.some((l) => l.threads.length === 0 && l.linkedThreads.length === 1)).toBe(true);
    expect(lanes.every((l) => (l.threads[0] ?? l.linkedThreads[0]) !== undefined)).toBe(true);

    expect(validWorkstreamName("-")).toBe(false);
    expect(validWorkstreamName("a/b")).toBe(false);
    expect(validWorkstreamName("ungrouped")).toBe(false);
    expect(validWorkstreamName("Valid Name")).toBe(true);
  });

  it("hides ws:instructions setup turns on lead threads", () => {
    const items = [
      { item: { type: "user_message", messageId: "ws:instructions:1", runId: "r0" } },
      { item: { type: "assistant_message", messageId: "a0", runId: "r0" } },
      { item: { type: "user_message", messageId: "u1", runId: "r1" } },
      { item: { type: "assistant_message", messageId: "a1", runId: "r1" } },
    ];
    expect(hideLeadSetup(items).map((x) => x.item.messageId)).toEqual(["u1", "a1"]);
  });

  it("builds goal map inputs with subagents, written filter, and suggestions", () => {
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const makeShell = (overrides: Partial<EnvironmentThreadShell>): EnvironmentThreadShell =>
      ({
        environmentId: ENV_A,
        id: ThreadId.make("t-1"),
        projectId: PROJ_1,
        title: "Thread",
        archivedAt: null,
        deletedAt: null,
        latestUserMessageAt: null,
        pendingBackgroundTasks: [],
        runningSubagentCount: 0,
        delegatedFrom: null,
        workflowRun: null,
        handoff: null,
        source: { tags: [] },
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          sideChat: false,
        },
        ...overrides,
      }) as unknown as EnvironmentThreadShell;

    const parentThread = makeThread({
      threadId: "t-parent",
      tags: ["ws:Alpha"],
      title: "Parent task",
      updatedAt: "2026-12-10T11:00:00.000Z",
    });
    const childThread = makeThread({
      threadId: "t-child",
      title: "Subagent task",
      tags: [],
      excluded: true,
      updatedAt: "2026-12-10T11:05:00.000Z",
    });
    const ungroupedWritten = makeThread({
      threadId: "t-ungrouped-written",
      title: "Written loose thread",
      tags: [],
      updatedAt: "2026-12-10T11:10:00.000Z",
    });
    const ungroupedWritten2 = makeThread({
      threadId: "t-ungrouped-written-2",
      title: "Written loose thread 2",
      tags: [],
      updatedAt: "2026-12-10T11:12:00.000Z",
    });
    const ungroupedBlank = makeThread({
      threadId: "t-ungrouped-blank",
      title: "Blank loose thread",
      tags: [],
      updatedAt: "2026-12-10T11:15:00.000Z",
    });
    const threads = [
      parentThread,
      childThread,
      ungroupedWritten,
      ungroupedWritten2,
      ungroupedBlank,
    ];
    const shells = [
      makeShell({
        id: ThreadId.make("t-parent"),
        latestUserMessageAt: "2026-12-10T11:00:00.000Z",
        pendingBackgroundTasks: [
          {
            taskId: "bg-1",
            kind: "subagent",
            childThreadId: ThreadId.make("t-child"),
            label: "Subagent",
          },
        ],
      } as unknown as Partial<EnvironmentThreadShell>),
      makeShell({
        id: ThreadId.make("t-child"),
        lineage: {
          parentThreadId: ThreadId.make("t-parent"),
          relationshipToParent: "subagent",
          sideChat: false,
        },
      } as unknown as Partial<EnvironmentThreadShell>),
      makeShell({
        id: ThreadId.make("t-ungrouped-written"),
        latestUserMessageAt: "2026-12-10T11:10:00.000Z",
      }),
      makeShell({
        id: ThreadId.make("t-ungrouped-written-2"),
        latestUserMessageAt: "2026-12-10T11:12:00.000Z",
      }),
      makeShell({
        id: ThreadId.make("t-ungrouped-blank"),
        latestUserMessageAt: null,
      }),
    ];
    const grouped = groupWorkstreams(threads, [], now);
    const map = buildGoalMapData({
      shells,
      threads,
      workstreams: grouped.workstreams,
      ungrouped: grouped.ungrouped,
      goals: dictionary<string | null>({ Alpha: "Ship Slice 2" }),
      briefs: dictionary(),
      goalLines: new Map([
        [
          threadKey(ungroupedWritten),
          {
            environmentId: ENV_A,
            threadId: ThreadId.make("t-ungrouped-written"),
            goal: "Audit metrics",
            covers: "c1",
            updatedAt: "2026-12-10T11:10:00.000Z",
          },
        ],
      ]),
      suggestions: [
        {
          id: "sug-1",
          name: "Metrics Cleanup",
          goal: "Clean up metrics pipeline",
          source: "model",
          threads: [
            { environmentId: ENV_A, threadId: ungroupedWritten.threadId },
            { environmentId: ENV_A, threadId: ungroupedWritten2.threadId },
          ],
        },
      ],
    });

    const alphaNode = map.open.find((n) => n.workstream?.name === "Alpha");
    expect(alphaNode?.goal).toBe("Ship Slice 2");
    expect(alphaNode?.children[0]?.children[0]?.thread?.threadId).toBe(ThreadId.make("t-child"));
    expect(alphaNode?.children[0]?.children[0]?.tone).toBe("moving");
    // Suggested group folds the two written loose threads; blank thread is omitted.
    const sugNode = map.open.find((n) => n.suggestion?.id === "sug-1");
    expect(sugNode?.label).toBe("Metrics Cleanup");
    expect(sugNode?.children).toHaveLength(2);
    expect(map.open.some((n) => n.thread?.threadId === ThreadId.make("t-ungrouped-blank"))).toBe(
      false,
    );
  });

  it("filters build candidates and resolves preferred project and newest owner-started model", () => {
    const p1 = ProjectId.make("proj-1");
    const p2 = ProjectId.make("proj-2");
    const defaultModel = {
      provider: "codex" as const,
      model: "gpt-6-default",
    };
    const newerModel = {
      provider: "claudeAgent" as const,
      model: "claude-opus-5-5",
    };
    const olderModel = {
      provider: "codex" as const,
      model: "gpt-6-old",
    };
    const available = [
      { environmentId: ENV_A, id: p1, defaultModelSelection: defaultModel },
      { environmentId: ENV_A, id: p2, defaultModelSelection: defaultModel },
    ] as unknown as Parameters<typeof resolveBuildProjectKey>[0]["available"] &
      readonly NonNullable<Parameters<typeof resolveBuildModelSelection>[0]["project"]>[];
    const t1 = makeThread({ threadId: "b1", updatedAt: "2026-12-10T10:00:00.000Z" });
    const t2 = makeThread({ threadId: "b2", updatedAt: "2026-12-10T12:00:00.000Z" });
    const tSettled = makeThread({
      threadId: "b3",
      settledAt: "2026-12-10T11:00:00.000Z",
      updatedAt: "2026-12-10T11:00:00.000Z",
    });
    const tIneligible = makeThread({
      threadId: "b4",
      automaticEligible: false,
      updatedAt: "2026-12-10T13:00:00.000Z",
    });
    const goalLines = new Map([
      [
        threadKey(t1),
        {
          environmentId: ENV_A,
          threadId: t1.threadId,
          goal: "First",
          covers: "c1",
          updatedAt: t1.updatedAt,
        },
      ],
      [
        threadKey(t2),
        {
          environmentId: ENV_A,
          threadId: t2.threadId,
          goal: "Second",
          covers: "c2",
          updatedAt: t2.updatedAt,
        },
      ],
      [
        threadKey(tSettled),
        {
          environmentId: ENV_A,
          threadId: tSettled.threadId,
          goal: "Settled",
          covers: "c3",
          updatedAt: tSettled.updatedAt,
        },
      ],
      [
        threadKey(tIneligible),
        {
          environmentId: ENV_A,
          threadId: tIneligible.threadId,
          goal: "Offline",
          covers: "c4",
          updatedAt: tIneligible.updatedAt,
        },
      ],
    ]);

    const candidates = buildWorkstreamCandidates({
      threads: [t1, t2, tSettled, tIneligible],
      goalLines,
    });
    expect(candidates.map((c) => c.threadId)).toEqual([t2.threadId, t1.threadId]);

    const shells = [
      {
        environmentId: ENV_A,
        id: t1.threadId,
        projectId: p2,
        modelSelection: olderModel,
      },
      {
        environmentId: ENV_A,
        id: t2.threadId,
        projectId: p2,
        modelSelection: newerModel,
      },
    ] as unknown as Parameters<typeof resolveBuildModelSelection>[0]["shells"];
    expect(
      resolveBuildProjectKey({
        available,
        gatheredRefs: [
          { environmentId: ENV_A, threadId: t1.threadId },
          { environmentId: ENV_A, threadId: t2.threadId },
        ],
        shells,
      }),
    ).toBe(buildProjectKey(available[1]!));

    expect(
      resolveBuildModelSelection({
        project: available[1]!,
        threads: [t1, t2],
        shells,
      }),
    ).toEqual(newerModel);

    // Project with no started threads falls back to defaultModelSelection.
    expect(
      resolveBuildModelSelection({
        project: available[0]!,
        threads: [t1, t2],
        shells,
      }),
    ).toEqual(defaultModel);
  });

  it("keeps build draft, prompt, and goal zoom writes isolated from workstreamsDataAtom", () => {
    const unmount = appAtomRegistry.mount(workstreamsDataAtom);
    try {
      const before = appAtomRegistry.get(workstreamsDataAtom);
      appAtomRegistry.set(workstreamBuildPromptAtom, "Carry forward billing cleanup");
      appAtomRegistry.set(workstreamGoalZoomAtom, 2);
      appAtomRegistry.set(workstreamBuildDraftAtom, {
        plan: { name: "Billing", goal: "Clean up billing", threads: [], start: [] },
        name: "Billing",
        projectKey: "",
        gather: new Set<string>(),
        start: new Set<number>(),
        sendIds: [],
        state: "planned",
        refusal: "",
      });
      expect(appAtomRegistry.get(workstreamsDataAtom)).toBe(before);
    } finally {
      appAtomRegistry.set(workstreamBuildPromptAtom, "");
      appAtomRegistry.set(workstreamGoalZoomAtom, 1);
      appAtomRegistry.set(workstreamBuildDraftAtom, null);
      unmount();
    }
  });

  it("syncWorkstreamGoals sends strictly read-only RPCs, re-reads on force, and drops stale organizer replies", async () => {
    const presAtom = mockPresentationsAtom.current as Atom.Writable<unknown, unknown>;
    const shellsAtom = mockShellsAtom.current as Atom.Writable<unknown, unknown>;
    appAtomRegistry.set(
      presAtom,
      new Map([
        [ENV_A, { connection: { phase: "connected" }, entry: { target: { label: "Mac A" } } }],
        [ENV_B, { connection: { phase: "connected" }, entry: { target: { label: "Mac B" } } }],
      ]),
    );
    const t1 = ThreadId.make("goal-t1");
    appAtomRegistry.set(shellsAtom, [
      {
        environmentId: ENV_A,
        id: t1,
        projectId: PROJ_1,
        title: "Goal thread",
        createdAt: "2026-12-10T10:00:00.000Z",
        updatedAt: "2026-12-10T10:00:00.000Z",
        archivedAt: null,
        deletedAt: null,
        settledAt: null,
        snoozedUntil: null,
        latestUserMessageAt: "2026-12-10T10:00:00.000Z",
        latestUserAuthoredMessageAt: "2026-12-10T10:00:00.000Z",
        latestRun: null,
        hasActionableProposedPlan: false,
        pullRequests: [],
        pendingBackgroundTasks: [],
        runningSubagentCount: 0,
        delegatedFrom: null,
        workflowRun: null,
        handoff: null,
        scheduledTaskId: null,
        branch: null,
        worktreePath: null,
        source: { tags: [], pendingRuntimeRequest: null },
        lineage: { parentThreadId: null, relationshipToParent: null, sideChat: false },
      },
    ]);
    updateWorkstreamStore({ organizer: ENV_A });

    const goalCalls: Array<{
      environmentId: EnvironmentId;
      input: { read: unknown[]; label: unknown[] };
    }> = [];
    const suggestionCalls: Array<{ environmentId: EnvironmentId; input: unknown }> = [];
    const deferred: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    let suggestionRound = 0;

    mockRunAtomCommand.mockImplementation(
      (
        _registry: unknown,
        cmd: { __cmd?: string },
        req: { environmentId: EnvironmentId; input: unknown },
      ) => {
        if (cmd.__cmd === "goals") {
          goalCalls.push(req as (typeof goalCalls)[number]);
          return Promise.resolve({
            _tag: "Success",
            value: {
              goals: [
                {
                  environmentId: ENV_A,
                  threadId: t1,
                  goal: "Ship iOS goals",
                  covers: "c1",
                  updatedAt: "2026-12-10T10:00:00.000Z",
                },
              ],
            },
          });
        }
        if (cmd.__cmd === "suggestions") {
          suggestionCalls.push(req);
          suggestionRound += 1;
          if (suggestionRound === 3) {
            return new Promise((resolve) => {
              deferred.resolve = resolve;
            });
          }
          return Promise.resolve({
            _tag: "Success",
            value: {
              covers: `cov-${suggestionRound}`,
              suggestions: [
                {
                  id: `sug-${suggestionRound}`,
                  name: `Group ${suggestionRound}`,
                  goal: "Group goal",
                  source: "model",
                  threads: [{ environmentId: ENV_A, threadId: t1 }],
                },
              ],
            },
          });
        }
        return Promise.resolve(AsyncResult.initial());
      },
    );

    // First read: read-only goals (label: []) and read-only suggestions (READ_SUGGESTIONS_INPUT).
    await syncWorkstreamGoals(false);
    expect(goalCalls).toHaveLength(1);
    expect(goalCalls[0]!.input.label).toEqual([]);
    expect(goalCalls[0]!.input.read).toHaveLength(1);
    expect(suggestionCalls).toHaveLength(1);
    expect(suggestionCalls[0]!.input).toEqual(READ_SUGGESTIONS_INPUT);
    expect(appAtomRegistry.get(workstreamStoreAtom).suggestions.map((s) => s.id)).toEqual([
      "sug-1",
    ]);

    // Forced reopen read re-fetches both goal lines and suggestions with zero model calls.
    await syncWorkstreamGoals(true);
    expect(goalCalls).toHaveLength(2);
    expect(goalCalls[1]!.input.label).toEqual([]);
    expect(suggestionCalls).toHaveLength(2);
    expect(suggestionCalls[1]!.input).toEqual(READ_SUGGESTIONS_INPUT);
    expect(appAtomRegistry.get(workstreamStoreAtom).suggestions.map((s) => s.id)).toEqual([
      "sug-2",
    ]);

    // If organizer switches while a read is in flight, the stale reply is dropped.
    const inFlight = syncWorkstreamGoals(true);
    await Promise.resolve();
    await Promise.resolve();
    updateWorkstreamStore({ organizer: ENV_B });
    deferred.resolve?.({
      _tag: "Success",
      value: {
        covers: "stale-from-A",
        suggestions: [{ id: "stale-A", name: "Stale", goal: "", source: "model", threads: [] }],
      },
    });
    await inFlight;
    expect(appAtomRegistry.get(workstreamStoreAtom).suggestions.map((s) => s.id)).toEqual([
      "sug-2",
    ]);

    // Next sync on ENV_B resets ENV_A's stored goal lines & suggestions before reading ENV_B.
    await syncWorkstreamGoals(false);
    expect(appAtomRegistry.get(workstreamStoreAtom).suggestionsOrganizer).toBe(ENV_B);
    expect(appAtomRegistry.get(workstreamStoreAtom).suggestions.map((s) => s.id)).toEqual([
      "sug-4",
    ]);
  });

  it("canCommitBuildPlan rejects disabled workstreams, switched organizers, read-only organizers, and superseded requests", () => {
    expect(
      canCommitBuildPlan({
        enabled: true,
        expectedOrganizer: ENV_A,
        liveOrganizer: ENV_A,
        operableIds: [ENV_A],
        request: 3,
        newestRequest: 3,
      }),
    ).toBe(true);
    expect(
      canCommitBuildPlan({
        enabled: false,
        expectedOrganizer: ENV_A,
        liveOrganizer: ENV_A,
        operableIds: [ENV_A],
        request: 3,
        newestRequest: 3,
      }),
    ).toBe(false);
    expect(
      canCommitBuildPlan({
        enabled: true,
        expectedOrganizer: ENV_A,
        liveOrganizer: ENV_B,
        operableIds: [ENV_A, ENV_B],
        request: 3,
        newestRequest: 3,
      }),
    ).toBe(false);
    expect(
      canCommitBuildPlan({
        enabled: true,
        expectedOrganizer: ENV_A,
        liveOrganizer: ENV_A,
        operableIds: [ENV_B],
        request: 3,
        newestRequest: 3,
      }),
    ).toBe(false);
    expect(
      canCommitBuildPlan({
        enabled: true,
        expectedOrganizer: ENV_A,
        liveOrganizer: ENV_A,
        operableIds: [ENV_A],
        request: 2,
        newestRequest: 3,
      }),
    ).toBe(false);
  });
});
