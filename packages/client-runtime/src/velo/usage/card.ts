import type { UsageCardSettings } from "@t3tools/contracts";
import { msg, type M } from "gt-i18n";
import { collectUsageAccountRows, usageCardGroups, toggleCardItem } from "./rows.ts";

export function usageCardOptions(
  presentations: Parameters<typeof collectUsageAccountRows>[0],
  card: UsageCardSettings,
  m: M,
) {
  const names = new Map([
    ["claudeAgent", "Claude"],
    ["codex", "Codex"],
    ["antigravity", "Gemini"],
    ["http", "HTTP"],
  ]);
  const item = (label: string, id: string, kind: "Machines" | "Providers" | "Accounts") => {
    const hidden = `hidden${kind}` as const;
    const pins = kind === "Machines" ? null : (`pinned${kind}` as const);
    return {
      key: kind + id,
      label,
      child: kind === "Accounts",
      visible: !card[hidden].includes(id),
      toggle: { ...card, [hidden]: toggleCardItem(card[hidden], id) },
      pin: pins
        ? {
            selected: card[pins].includes(id),
            next: { ...card, [pins]: toggleCardItem(card[pins], id) },
          }
        : null,
    };
  };
  return [
    {
      key: "machines",
      label: m(msg("Machines")),
      visible: card.showMachines,
      toggle: { ...card, showMachines: !card.showMachines },
      pin: null,
      child: false,
    },
    ...[...presentations].flatMap(([id, env]) =>
      "enabled" in env.entry && env.entry.enabled === false
        ? []
        : [{ ...item(env.entry.target.label, id, "Machines"), child: true }],
    ),
    {
      key: "accounts",
      label: m(msg("Usage limits")),
      visible: card.showAccounts,
      toggle: { ...card, showAccounts: !card.showAccounts },
      pin: null,
      child: false,
    },
    ...usageCardGroups(collectUsageAccountRows(presentations, [], undefined, true)).flatMap(
      ({ driver, accounts }) => [
        item(names.get(driver) ?? driver, driver, "Providers"),
        ...accounts.map((row) =>
          item([row.name, row.secondaryLabel].filter(Boolean).join(" · "), row.key, "Accounts"),
        ),
      ],
    ),
  ];
}
