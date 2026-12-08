const filtered = new WeakMap<object, readonly unknown[]>();
export function hideLeadSetup<
  T extends { item: { type: string; messageId?: string; createdBy?: string; runId: unknown } },
>(items: readonly T[]) {
  const cached = filtered.get(items);
  if (cached) return cached as readonly T[];
  const setup = items.find(
    ({ item }) => item.type === "user_message" && item.messageId?.startsWith("ws:instructions:"),
  );
  if (!setup) {
    filtered.set(items, items);
    return items;
  }
  const result = items.filter(
    ({ item }) =>
      item !== setup.item && (setup.item.runId == null || item.runId !== setup.item.runId),
  );
  filtered.set(items, result);
  return result;
}
