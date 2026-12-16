import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { makeRun } from "../../testkit/PersistenceFixtures.ts";
import {
  MAX_AUTO_FALLBACK_AGE_MS,
  providerFallbackCommand,
  selectFallbackModelSelection,
} from "./ProviderFallback.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

const NOW_ISO = "2026-12-16T20:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly modelSlug: string;
  readonly modelName: string;
  readonly optionId: string;
  readonly optionValues: ReadonlyArray<string>;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly status?: ServerProvider["status"];
  readonly authStatus?: ServerProvider["auth"]["status"];
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    version: "1.0.0",
    status: input.status ?? "ready",
    auth: { status: input.authStatus ?? "authenticated" },
    checkedAt: NOW_ISO,
    models: [
      {
        slug: input.modelSlug,
        name: input.modelName,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: input.optionId,
              label: input.optionId,
              type: "select",
              options: input.optionValues.map((id) => ({ id, label: id })),
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

const PROVIDERS: ReadonlyArray<ServerProvider> = [
  makeProvider({
    instanceId: "codex",
    driver: "codex",
    modelSlug: "gpt-6.3-astra",
    modelName: "GPT 6.3 Astra",
    optionId: "reasoningEffort",
    optionValues: ["low", "medium", "high", "xhigh", "max"],
  }),
  makeProvider({
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    modelSlug: "claude-opus-5-5",
    modelName: "Claude Opus 5.5",
    optionId: "effort",
    optionValues: ["low", "medium", "high", "xhigh", "max"],
  }),
  makeProvider({
    instanceId: "antigravity",
    driver: "antigravity",
    modelSlug: "gemini-4-neon",
    modelName: "Gemini 4 Neon",
    optionId: "thought_level",
    optionValues: ["low", "medium", "high"],
  }),
];

function makeRunRecord(input: {
  readonly id: string;
  readonly instanceId: string;
  readonly model: string;
  readonly optionId?: string;
  readonly optionValue?: string;
  readonly continuationOf?: string;
}): OrchestrationV2Run {
  return makeRun(
    ThreadId.make("thread:fallback-test"),
    RunId.make(input.id),
    DateTime.makeUnsafe(NOW_MS - 60_000),
    {
      status: "failed",
      providerInstanceId: ProviderInstanceId.make(input.instanceId),
      modelSelection: {
        instanceId: ProviderInstanceId.make(input.instanceId),
        model: input.model,
        ...(input.optionId !== undefined && input.optionValue !== undefined
          ? { options: [{ id: input.optionId, value: input.optionValue }] }
          : {}),
      },
      ...(input.continuationOf !== undefined
        ? { providerFallbackOfRunId: RunId.make(input.continuationOf) }
        : {}),
      startedAt: DateTime.makeUnsafe(NOW_MS - 55_000),
      completedAt: DateTime.makeUnsafe(NOW_MS - 10_000),
    },
  );
}

function makeCandidate(
  overrides: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate> = {},
): ProjectionStore.ProjectionLimitRecoveryCandidate {
  return {
    id: ThreadId.make("thread:fallback-test"),
    status: "failed",
    lastErrorClass: "provider_error",
    latestRunId: RunId.make("run:1"),
    usageLimitResetAt: null,
    providerRecoveryKind: "provider_overload",
    providerRecoveryAt: DateTime.formatIso(DateTime.makeUnsafe(NOW_MS + 60_000)),
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    latestRunCompletedAt: DateTime.makeUnsafe(NOW_MS - 10_000),
    updatedAt: DateTime.makeUnsafe(NOW_MS - 10_000),
    limitRecovery: null,
    snoozedUntil: null,
    lineage: {
      parentThreadId: null,
      rootThreadId: ThreadId.make("thread:fallback-test"),
      relationshipToParent: null,
    },
    ...overrides,
  };
}

describe("ProviderFallback", () => {
  it("switches an overloaded Codex xhigh thread to Claude Opus 5.5 xhigh", () => {
    const run1 = makeRunRecord({
      id: "run:1",
      instanceId: "codex",
      model: "gpt-6.3-astra",
      optionId: "reasoningEffort",
      optionValue: "xhigh",
    });
    const cmd = providerFallbackCommand({
      thread: makeCandidate(),
      latestRun: run1,
      chainRuns: [run1],
      providers: PROVIDERS,
      nowMs: NOW_MS,
    });
    assert.isNotNull(cmd);
    assert.equal(cmd.type, "message.dispatch");
    if (cmd.type !== "message.dispatch") return;
    assert.deepEqual(cmd.modelSelection, {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "xhigh" }],
    });
    assert.equal(cmd.providerFallbackOfRunId, RunId.make("run:1"));
    assert.isUndefined(cmd.usageLimitContinuationOfRunId);
    assert.include(cmd.text, "GPT 6.3 Astra");
    assert.include(cmd.text, "Claude Opus 5.5");
  });

  it("switches on usage_limit even without resetAt, then hops to Gemini 4 Neon, then stops at 2 hops", () => {
    const run1 = makeRunRecord({
      id: "run:1",
      instanceId: "codex",
      model: "gpt-6.3-astra",
      optionId: "reasoningEffort",
      optionValue: "max",
    });
    const run2 = makeRunRecord({
      id: "run:2",
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      optionId: "effort",
      optionValue: "xhigh",
      continuationOf: "run:1",
    });
    const hop2 = providerFallbackCommand({
      thread: makeCandidate({
        latestRunId: RunId.make("run:2"),
        lastErrorClass: "usage_limit",
        usageLimitResetAt: null,
        providerRecoveryKind: undefined,
        providerRecoveryAt: undefined,
      }),
      latestRun: run2,
      chainRuns: [run2, run1],
      providers: PROVIDERS,
      nowMs: NOW_MS,
    });
    assert.isNotNull(hop2);
    assert.equal(hop2.type, "message.dispatch");
    if (hop2.type !== "message.dispatch") return;
    assert.deepEqual(hop2.modelSelection, {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    });

    const run3 = makeRunRecord({
      id: "run:3",
      instanceId: "antigravity",
      model: "gemini-4-neon",
      optionId: "thought_level",
      optionValue: "high",
      continuationOf: "run:2",
    });
    const hop3 = providerFallbackCommand({
      thread: makeCandidate({ latestRunId: RunId.make("run:3") }),
      latestRun: run3,
      chainRuns: [run3, run2, run1],
      providers: PROVIDERS,
      nowMs: NOW_MS,
    });
    assert.isNull(hop3);
  });

  it("never auto-switches delegated children or stale failures", () => {
    const run1 = makeRunRecord({
      id: "run:1",
      instanceId: "codex",
      model: "gpt-6.3-astra",
    });
    assert.isNull(
      providerFallbackCommand({
        thread: makeCandidate({
          lineage: {
            parentThreadId: ThreadId.make("thread:parent"),
            rootThreadId: ThreadId.make("thread:parent"),
            relationshipToParent: "subagent",
          },
        }),
        latestRun: run1,
        chainRuns: [run1],
        providers: PROVIDERS,
        nowMs: NOW_MS,
      }),
    );
    assert.isNull(
      providerFallbackCommand({
        thread: makeCandidate({
          delegatedFrom: {
            environmentId: "env:remote" as never,
            threadId: ThreadId.make("thread:remote-parent"),
            title: "Remote parent",
          },
        }),
        latestRun: run1,
        chainRuns: [run1],
        providers: PROVIDERS,
        nowMs: NOW_MS,
      }),
    );
    assert.isNull(
      providerFallbackCommand({
        thread: makeCandidate({
          lineage: {
            parentThreadId: ThreadId.make("thread:parent"),
            rootThreadId: ThreadId.make("thread:parent"),
            relationshipToParent: "fork",
            sideChat: true,
          },
        }),
        latestRun: run1,
        chainRuns: [run1],
        providers: PROVIDERS,
        nowMs: NOW_MS,
      }),
    );
    assert.isNull(
      providerFallbackCommand({
        thread: makeCandidate({
          lineage: {
            parentThreadId: null,
            rootThreadId: ThreadId.make("thread:fallback-test"),
            relationshipToParent: null,
            workflowStep: true,
          },
        }),
        latestRun: run1,
        chainRuns: [run1],
        providers: PROVIDERS,
        nowMs: NOW_MS,
      }),
    );
    assert.isNull(
      providerFallbackCommand({
        thread: makeCandidate({
          latestRunCompletedAt: DateTime.makeUnsafe(NOW_MS - MAX_AUTO_FALLBACK_AGE_MS - 1_000),
        }),
        latestRun: run1,
        chainRuns: [run1],
        providers: PROVIDERS,
        nowMs: NOW_MS,
      }),
    );
  });

  it("resolves Antigravity reasoning option via role='reasoning' even when id is thinking_level", () => {
    const agyWithThinkingLevel = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      modelSlug: "gemini-4-neon",
      modelName: "Gemini 4 Neon",
      optionId: "thinking_level",
      optionValues: ["low", "medium", "high"],
    });
    const providers: ReadonlyArray<ServerProvider> = [
      PROVIDERS[0]!,
      {
        ...agyWithThinkingLevel,
        models: [
          {
            ...agyWithThinkingLevel.models[0]!,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thinking_level",
                  label: "Thinking",
                  type: "select",
                  role: "reasoning",
                  options: ["low", "medium", "high"].map((id) => ({ id, label: id })),
                },
              ],
            },
          },
        ],
      },
    ];
    const selected = selectFallbackModelSelection({
      failedSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      },
      failedDriver: "codex",
      triedKeys: new Set(["codex:gpt-6.3-astra"]),
      providers,
    });
    assert.isNotNull(selected);
    assert.deepEqual(selected.modelSelection.options, [{ id: "thinking_level", value: "high" }]);
  });

  it("maps 'default' effort to 'high' and preserves 'low'", () => {
    const defaultEffort = selectFallbackModelSelection({
      failedSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "default" }],
      },
      failedDriver: "claudeAgent",
      triedKeys: new Set(["claudeAgent:claude-opus-5-5"]),
      providers: PROVIDERS,
    });
    assert.isNotNull(defaultEffort);
    assert.deepEqual(defaultEffort.modelSelection.options, [
      { id: "thought_level", value: "high" },
    ]);

    const lowEffort = selectFallbackModelSelection({
      failedSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
      failedDriver: "codex",
      triedKeys: new Set(["codex:gpt-6.3-astra"]),
      providers: PROVIDERS,
    });
    assert.isNotNull(lowEffort);
    assert.deepEqual(lowEffort.modelSelection.options, [{ id: "effort", value: "low" }]);
  });

  it("never ping-pongs back to an already-failed provider instance when starting on an alias or non-flagship model", () => {
    const run1 = makeRunRecord({
      id: "run:agy-default",
      instanceId: "antigravity",
      model: "antigravity-default",
    });
    const run2 = makeRunRecord({
      id: "run:opus-hop",
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      continuationOf: "run:agy-default",
    });
    const hop2 = providerFallbackCommand({
      thread: makeCandidate({ latestRunId: RunId.make("run:opus-hop") }),
      latestRun: run2,
      chainRuns: [run2, run1],
      providers: PROVIDERS,
      nowMs: NOW_MS,
    });
    assert.isNotNull(hop2);
    assert.equal(hop2.type, "message.dispatch");
    if (hop2.type !== "message.dispatch") return;
    assert.equal(hop2.modelSelection?.instanceId, ProviderInstanceId.make("codex"));
    assert.equal(hop2.modelSelection?.model, "gpt-6.3-astra");

    const sonnetRun1 = makeRunRecord({
      id: "run:sonnet-1",
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
    });
    const neonRun2 = makeRunRecord({
      id: "run:neon-2",
      instanceId: "antigravity",
      model: "gemini-4-neon",
      continuationOf: "run:sonnet-1",
    });
    const hop2FromSonnet = providerFallbackCommand({
      thread: makeCandidate({ latestRunId: RunId.make("run:neon-2") }),
      latestRun: neonRun2,
      chainRuns: [neonRun2, sonnetRun1],
      providers: PROVIDERS,
      nowMs: NOW_MS,
    });
    assert.isNotNull(hop2FromSonnet);
    assert.equal(hop2FromSonnet.type, "message.dispatch");
    if (hop2FromSonnet.type !== "message.dispatch") return;
    assert.equal(hop2FromSonnet.modelSelection?.instanceId, ProviderInstanceId.make("codex"));
    assert.equal(hop2FromSonnet.modelSelection?.model, "gpt-6.3-astra");
  });

  it("skips unavailable/unauthenticated fallback providers", () => {
    const providers = [
      PROVIDERS[0]!,
      makeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        modelSlug: "claude-opus-5-5",
        modelName: "Claude Opus 5.5",
        optionId: "effort",
        optionValues: ["high", "xhigh"],
        authStatus: "unauthenticated",
      }),
      PROVIDERS[2]!,
    ];
    const selected = selectFallbackModelSelection({
      failedSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      failedDriver: "codex",
      triedKeys: new Set(["codex:gpt-6.3-astra"]),
      providers,
    });
    assert.isNotNull(selected);
    assert.equal(selected.modelSelection.instanceId, ProviderInstanceId.make("antigravity"));
    assert.equal(selected.modelSelection.model, "gemini-4-neon");
    assert.deepEqual(selected.modelSelection.options, [{ id: "thought_level", value: "high" }]);
  });
});
