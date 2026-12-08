export function workstreamLeadName(tags: readonly string[]) {
  return tags.findLast((t) => t.startsWith("ws-lead:") && t.length > 8)?.slice(8);
}
export function launchedWorkstream(
  thread: { launchedBy?: { environmentId: string; threadId: string }; tags: readonly string[] },
  threads: readonly { environmentId: string; threadId: string; tags: readonly string[] }[],
) {
  if (thread.tags.some((t) => t.startsWith("ws:") || t.startsWith("ws~:"))) return undefined;
  const parent = threads.find(
    (t) =>
      t.environmentId === thread.launchedBy?.environmentId &&
      t.threadId === thread.launchedBy.threadId,
  );
  return parent ? workstreamLeadName(parent.tags) : undefined;
}

export type WorkstreamSend = {
  bestGuess?: boolean;
  status?: "delivered" | "refused";
  reason?: string;
  started?: boolean;
  environmentId?: string;
  threadId: string;
  text: string;
  messageId?: string;
  forwardId?: string;
};
export function readWorkstreamSend(value: unknown): WorkstreamSend | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("threadId" in value) ||
    !("text" in value) ||
    typeof value.threadId !== "string" ||
    !value.threadId ||
    typeof value.text !== "string"
  )
    return undefined;
  return {
    ...("bestGuess" in value && value.bestGuess === true ? { bestGuess: true } : {}),
    ...("status" in value && (value.status === "delivered" || value.status === "refused")
      ? { status: value.status }
      : {}),
    ...("reason" in value && typeof value.reason === "string" ? { reason: value.reason } : {}),
    ...("started" in value && value.started === true ? { started: true } : {}),
    threadId: value.threadId,
    text: value.text,
    ...("environmentId" in value && typeof value.environmentId === "string"
      ? { environmentId: value.environmentId }
      : {}),
    ...("messageId" in value && typeof value.messageId === "string"
      ? { messageId: value.messageId }
      : {}),
    ...("forwardId" in value && typeof value.forwardId === "string"
      ? { forwardId: value.forwardId }
      : {}),
  };
}
