import { expect, it } from "vite-plus/test";
import {
  UsageLimitSourceId,
  ProviderDriverKind,
  ProviderInstanceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { filterUsageSource } from "./filterLimits.ts";
const limits = { checkedAt: "2026-12-04T00:00:00.000Z", windows: [] };
const base: UsageLimitSourceSnapshot = {
  id: UsageLimitSourceId.make("test"),
  kind: "cliproxy",
  label: "Test",
  checkedAt: limits.checkedAt,
  accounts: [],
};
it("hides own agy and off/error hub rows as well as readable accounts, without hiding the remaining provider", () => {
  expect(
    filterUsageSource({ ...base, kind: "agy", ownAgyUsage: limits }, new Set(["antigravity"])),
  ).toBeNull();
  const hub: UsageLimitSourceSnapshot = {
    ...base,
    accounts: [
      { id: "claude", driver: ProviderDriverKind.make("claudeAgent"), usageLimits: limits },
    ],
    hubAccountStates: [
      {
        id: "claude",
        driver: "claudeAgent",
        disabled: false,
        unavailable: true,
        priority: 1,
        windows: [],
      },
      {
        id: "codex",
        driver: "codex",
        disabled: true,
        unavailable: false,
        priority: 2,
        windows: [],
      },
    ],
  };
  const visible = filterUsageSource(hub, new Set(["claudeAgent"]));
  expect(visible?.accounts).toEqual([]);
  expect(visible?.hubAccountStates?.map((state) => state.id)).toEqual(["codex"]);
  expect(filterUsageSource(hub, new Set(["claudeAgent", "codex"]))).toBeNull();
  expect(
    filterUsageSource(
      { ...base, hubAccountStates: [hub.hubAccountStates![0]!] },
      new Set(["claudeAgent"]),
    ),
  ).toBeNull();
});

it("hides only HTTP quotas tied to a filtered provider instance", () => {
  const codex = ProviderInstanceId.make("work-codex");
  const quota = { id: "codex", label: "Work", providerInstanceId: codex, windows: [] };
  const unbound = { id: "other", label: "Other", windows: [] };
  const source = { ...base, kind: "http" as const, quotaAccounts: [quota, unbound] };
  const hidden = new Set(["codex"]);
  const providers = [{ instanceId: codex, driver: ProviderDriverKind.make("codex") }];
  expect(filterUsageSource(source, hidden, providers)?.quotaAccounts).toEqual([unbound]);
  expect(filterUsageSource({ ...source, quotaAccounts: [quota] }, hidden, providers)).toBeNull();
});
