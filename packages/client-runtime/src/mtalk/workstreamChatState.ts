import { modelSelectionsEqual } from "@t3tools/shared/model";
import type {
  EnvironmentId,
  ModelSelection,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  RuntimeMode,
  ScopedThreadRef,
  ThreadId,
  WorkstreamSendTarget,
} from "@t3tools/contracts";
import { threadKey } from "./workstreams.ts";

export function pruneWorkstreamTabs(
  tabs: readonly ScopedThreadRef[],
  machines: ReadonlyMap<EnvironmentId, { connection: { phase: string } }>,
  loaded: ReadonlySet<EnvironmentId>,
  members: readonly (ScopedThreadRef & { archivedAt?: unknown })[],
  openedHere: ReadonlySet<string> = new Set(),
) {
  return tabs.filter((tab) => {
    const machine = machines.get(tab.environmentId);
    if (!machine) return false;
    if (machine.connection.phase !== "connected" || !loaded.has(tab.environmentId)) return true;
    if (openedHere.has(threadKey(tab))) return true;
    return members.some((member) => threadKey(member) === threadKey(tab) && !member.archivedAt);
  });
}

export type PendingWorkstreamSend = {
  /** Absent on older persisted sends. The current draft machine cannot prove their origin. */
  environmentId?: EnvironmentId;
  key: string;
  sendId: string;
  text: string;
  attachmentCount: number;
  originalKey?: string;
};

type SendTarget = WorkstreamSendTarget & {
  loadedModel?: ModelSelection;
  loadedRuntimeMode?: RuntimeMode;
};

export type SendAttachmentMeta = {
  readonly name: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly type: string;
};

const wireSendTarget = (target: SendTarget, expectedRuntimeMode?: RuntimeMode) =>
  target.type === "thread"
    ? {
        type: target.type,
        threadId: target.threadId,
        ...(target.environmentId ? { environmentId: target.environmentId } : {}),
        ...(expectedRuntimeMode ? { expectedRuntimeMode } : {}),
      }
    : { type: target.type };

export function workstreamSendIdentity(
  input: {
    environmentId: EnvironmentId;
    pending: PendingWorkstreamSend | null | undefined;
    target: SendTarget;
    text: string;
    attachments: readonly SendAttachmentMeta[];
  },
  newId: () => string,
): PendingWorkstreamSend {
  const key = JSON.stringify({
    environmentId: input.environmentId,
    text: input.text,
    target: wireSendTarget(input.target),
    attachments: input.attachments.map(({ name, sizeBytes, mimeType, type }) => ({
      name,
      sizeBytes,
      mimeType,
      type,
    })),
  });
  return input.pending?.environmentId === input.environmentId &&
    (input.pending.key === key || input.pending.originalKey === key)
    ? input.pending
    : {
        environmentId: input.environmentId,
        key,
        sendId: newId(),
        text: input.text,
        attachmentCount: input.attachments.length,
      };
}

export function workstreamSendPayload(
  input: Parameters<typeof workstreamSendIdentity>[0] & {
    modelSelection: ModelSelection;
    draftModel?: ModelSelection;
    runtimeMode: RuntimeMode;
    leadThreadId?: ThreadId;
    /** The identity this same send got before its upload; dispatch must reuse it, whatever its text. */
    previewIdentity?: PendingWorkstreamSend;
  },
  newId: () => string,
) {
  const { target } = input;
  const modelSelection =
    target.type === "thread" &&
    target.loadedModel &&
    modelSelectionsEqual(input.draftModel ?? input.modelSelection, target.loadedModel)
      ? undefined
      : input.modelSelection;
  // Auto still sends the mode: the server applies it only to threads it creates.
  const runtimeMode =
    target.type === "thread" &&
    (target.threadId === input.leadThreadId || input.runtimeMode === target.loadedRuntimeMode)
      ? undefined
      : input.runtimeMode;
  return {
    identity:
      input.previewIdentity?.environmentId === input.environmentId
        ? input.previewIdentity
        : workstreamSendIdentity(input, newId),
    // The selection guards a new dispatch but must not split a retry from its receipt.
    target: wireSendTarget(target, target.loadedRuntimeMode),
    modelSelection,
    runtimeMode,
  };
}

export function recoveredWorkstreamSend(pending: PendingWorkstreamSend) {
  let key: Record<string, unknown>;
  try {
    key = JSON.parse(pending.key);
  } catch {
    return pending;
  }
  return {
    ...pending,
    originalKey: pending.originalKey ?? pending.key,
    key: JSON.stringify({ ...key, attachments: [] }),
  };
}

export function workstreamMessageRun<R extends Pick<OrchestrationV2Run, "id" | "userMessageId">>(
  projection: {
    runs: readonly R[];
    messages: readonly Pick<OrchestrationV2ConversationMessage, "id" | "runId">[];
  },
  messageId: string | undefined,
): R | undefined {
  if (!messageId) return undefined;
  const matchedRunId = projection.messages.find((m) => m.id === messageId)?.runId;
  return projection.runs.find(
    (r) => r.userMessageId === messageId || (matchedRunId != null && r.id === matchedRunId),
  );
}

export function workstreamReceiptAnswer(
  projection: {
    runs: readonly Pick<OrchestrationV2Run, "id" | "userMessageId" | "status" | "ordinal">[];
    messages: readonly Pick<
      OrchestrationV2ConversationMessage,
      "id" | "runId" | "role" | "streaming" | "text"
    >[];
  },
  messageId: string | undefined,
) {
  const run = workstreamMessageRun(projection, messageId);
  return run?.status === "completed" &&
    !projection.runs.some((other) => other.ordinal > run.ordinal)
    ? (projection.messages
        .filter((m) => m.runId === run.id && m.role === "assistant" && !m.streaming)
        .at(-1)?.text ?? "")
    : "";
}

/** What to do on mount with a send left unresolved by a reload: clear it, restore its text, or keep its identity. */
export function recoverPendingSend(input: {
  environmentId: EnvironmentId;
  pending: PendingWorkstreamSend;
  receipts: readonly { sendId: string; status: string }[];
  inFlight: boolean;
  composerText: string;
  /** Attachments still in the composer, which a reload may have kept. */
  composerAttachmentCount?: number;
}):
  | { action: "skip" }
  | { action: "clear"; restoreText?: string; lostAttachments: boolean }
  | {
      action: "keep";
      pending: PendingWorkstreamSend;
      restoreText?: string;
      lostAttachments: boolean;
    } {
  const { pending, composerText } = input;
  if (input.inFlight || pending.environmentId !== input.environmentId) return { action: "skip" };
  const receipt = input.receipts.find((r) => r.sendId === pending.sendId);
  const restore = !composerText && pending.text ? { restoreText: pending.text } : {};
  const lostAttachments =
    !composerText && pending.attachmentCount > 0 && !input.composerAttachmentCount;
  if (receipt && receipt.status !== "refused") return { action: "clear", lostAttachments: false };
  // Refused: the receipt keeps only a preview, so give the full text back; a retry is a new send.
  if (receipt) return { action: "clear", ...restore, lostAttachments };
  // Unknown outcome: keep the identity so a retry cannot deliver twice, unless Mark has moved on.
  if (composerText && composerText !== pending.text) return { action: "skip" };
  return { action: "keep", pending: recoveredWorkstreamSend(pending), ...restore, lostAttachments };
}

const filteredLeadSetup = new WeakMap<object, readonly unknown[]>();

/** Hides the initial `ws:instructions:` setup turn when viewing a workstream lead thread. */
export function hideLeadSetup<
  T extends { item: { type: string; messageId?: string; createdBy?: string; runId: unknown } },
>(items: readonly T[]) {
  const cached = filteredLeadSetup.get(items);
  if (cached) return cached as readonly T[];
  const setup = items.find(
    ({ item }) => item.type === "user_message" && item.messageId?.startsWith("ws:instructions:"),
  );
  if (!setup) {
    filteredLeadSetup.set(items, items);
    return items;
  }
  const result = items.filter(
    ({ item }) =>
      item !== setup.item && (setup.item.runId == null || item.runId !== setup.item.runId),
  );
  filteredLeadSetup.set(items, result);
  return result;
}
