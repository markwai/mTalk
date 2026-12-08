export function hideLeadSetup<
  T extends { item: { type: string; messageId?: string; createdBy?: string; runId: unknown } },
>(items: readonly T[]) {
  const setup = items.find(
    ({ item }) => item.type === "user_message" && item.messageId?.startsWith("ws:instructions:"),
  );
  if (!setup) return items;
  return items.filter(
    ({ item }) =>
      item !== setup.item && (setup.item.runId == null || item.runId !== setup.item.runId),
  );
}
