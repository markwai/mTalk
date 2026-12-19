import { collectLimitNotices } from "@t3tools/shared/usageLimitsCopy";
import {
  DEFAULT_USAGE_CARD,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type UsageAccountOrder,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  sameUsageLimitCommandCoverage,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import {
  collectUsageAccountRows,
  sortUsageAccountRows,
  replaceUsageAccountOrder,
  moveUsageAccountOrder,
  type UsageAccountRow,
  collectUsageAccountGroups,
  isUsageCardDriver,
  usageCardGroups,
  usageRowLimits,
  usageRowStaleNote,
  usageRowStatus,
  usageRowMessage,
  formatUsageNumber,
} from "./rows.ts";

const source: UsageLimitSourceSnapshot = {
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "Hub",
  endpoint: "http://127.0.0.1:8317",
  checkedAt: "2026-12-04T12:00:00.000Z",
  accounts: [
    {
      id: "account.json",
      driver: ProviderDriverKind.make("codex"),
      email: "account@example.com",
      usageLimits: {
        checkedAt: "2026-12-04T12:00:00.000Z",
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 25 }],
      },
    },
  ],
};
const presentations = (snapshot: UsageLimitSourceSnapshot): LimitPresentations =>
  new Map([
    [
      EnvironmentId.make("mac"),
      {
        entry: { target: { label: "Mac" } },
        serverConfig: { providers: [], usageLimitSources: [snapshot] },
      },
    ],
  ]);
it("leaves existing readings and pools unchanged when full hub state is present, while showing off and errored accounts", () => {
  const before = presentations(source);
  const after = presentations({
    ...source,
    hubAccountStates: [
      {
        id: "account.json",
        driver: "codex",
        email: "account@example.com",
        disabled: false,
        unavailable: false,
        priority: 100,
        windows: [],
      },
      {
        id: "off.json",
        driver: "codex",
        email: "off@example.com",
        disabled: true,
        unavailable: false,
        priority: 80,
        windows: [{ id: "stale", label: "Weekly", kind: "weekly", usedPercent: 25 }],
      },
      {
        id: "error.json",
        driver: "claudeAgent",
        email: "error@example.com",
        disabled: false,
        unavailable: true,
        priority: 90,
        windows: [],
        status: "error",
        statusMessage: "invalid grant (retrying)",
        errorText: "Full underlying error",
      },
    ],
  });
  expect(collectLimitAccounts(after)).toEqual(collectLimitAccounts(before));
  expect(collectLimitPools(collectLimitAccounts(after), 0)).toEqual(
    collectLimitPools(collectLimitAccounts(before), 0),
  );
  const rows = collectUsageAccountRows(after);
  expect(rows).toHaveLength(3);
  expect(rows.map((row) => row.name)).toEqual([
    "error@example.com",
    "account@example.com",
    "off@example.com",
  ]);
  expect(usageRowLimits(rows[2]!, 0).windows).toEqual([]);
  expect(collectUsageAccountRows(before)).toHaveLength(1);
});

it("preserves every reporting driver and HTTP account while pinning and hiding only on cards", () => {
  const data = presentations({
    ...source,
    accounts: [
      source.accounts[0]!,
      { ...source.accounts[0]!, id: "grok", driver: ProviderDriverKind.make("grok") },
    ],
  });
  const http = presentations({
    ...source,
    kind: "http",
    accounts: [],
    quotaAccounts: ["a", "b"].map((id) => ({
      id,
      label: id,
      windows: [{ id: "month", kind: "monthly", label: "Month", usedPercent: 5 }],
    })),
  });
  const inputs = new Map([
    ...data,
    [EnvironmentId.make("second"), [...http.values()][0]!] as const,
  ]);
  const rows = collectUsageAccountRows(inputs, [], undefined, true);
  expect(rows.map((r) => r.driver).sort()).toEqual(["codex", "grok", "http", "http"]);
  const pin = rows.find((r) => r.name === "b")!.key;
  const shown = usageCardGroups(rows, {
    ...DEFAULT_USAGE_CARD,
    pinnedProviders: ["http"],
    hiddenProviders: ["codex"],
    pinnedAccounts: [pin],
  });
  expect(shown.map((r) => r.driver)).toEqual(["http", "grok"]);
  expect(shown[0]!.accounts.map((r) => r.name)).toEqual(["b", "a"]);
  expect(usageRowLimits(shown[0]!.accounts[0]!, 0).windows).toHaveLength(1);
  expect(
    usageCardGroups(rows, { ...DEFAULT_USAGE_CARD, hiddenAccounts: [pin] }).flatMap(
      (g) => g.accounts,
    ),
  ).toHaveLength(3);
  expect(usageCardGroups(rows, { ...DEFAULT_USAGE_CARD, showAccounts: false })).toEqual([]);
  expect(usageCardGroups(rows).flatMap((g) => g.accounts)).toHaveLength(4);
});

it("keeps Gemini readings from two Macs separate and names their Macs", () => {
  const provider = {
    instanceId: ProviderInstanceId.make("agy"),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "private-profile@example.com" },
    checkedAt: source.checkedAt,
    models: [],
    skills: [],
    slashCommands: [],
    usageLimits: source.accounts[0]!.usageLimits,
  } satisfies ServerProvider;
  const selected: LimitPresentations = new Map(
    ["One", "Two"].map((label) => [
      EnvironmentId.make(label),
      {
        entry: { target: { label } },
        serverConfig: {
          providers: [provider],
          usageLimitSources: [
            { ...source, kind: "agy", accounts: [], ownAgyUsage: source.accounts[0]!.usageLimits },
          ],
        },
      },
    ]),
  );
  expect(collectUsageAccountRows(selected).map((row) => row.name)).toEqual(["One", "Two"]);
  expect(collectLimitAccounts(selected)).toHaveLength(2);
  expect(collectLimitAccounts(selected).every((account) => account.email === undefined)).toBe(true);
});

it.each([false, true])(
  "own agy works with provider enabled=%s and switching off restores its current behavior",
  (enabled) => {
    const provider = {
      instanceId: ProviderInstanceId.make("agy"),
      driver: ProviderDriverKind.make("antigravity"),
      enabled,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: source.checkedAt,
      models: [],
      skills: [],
      slashCommands: [],
      usageLimits: source.accounts[0]!.usageLimits,
    } satisfies ServerProvider;
    const own: UsageLimitSourceSnapshot = {
      ...source,
      kind: "agy",
      accounts: [],
      ownAgyUsage: {
        ...source.accounts[0]!.usageLimits,
        windows: [{ id: "gemini", kind: "weekly", label: "Gemini", usedPercent: 75 }],
      },
    };
    const selected = (on: boolean, snapshot: ServerProvider = provider): LimitPresentations =>
      new Map([
        [
          EnvironmentId.make("mac"),
          {
            entry: { target: { label: "Mac" } },
            serverConfig: { providers: [snapshot], usageLimitSources: on ? [own] : [] },
          },
        ],
      ]);
    expect(collectLimitAccounts(selected(true))).toHaveLength(1);
    expect(collectLimitAccounts(selected(true))[0]?.limits.windows[0]?.usedPercent).toBe(75);
    expect(collectLimitAccounts(selected(false))).toHaveLength(enabled ? 1 : 0);
    expect(collectLimitAccounts(selected(false))[0]?.limits.windows[0]?.usedPercent).toBe(
      enabled ? 25 : undefined,
    );
    expect(provider.enabled).toBe(enabled);
    expect(sameUsageLimitCommandCoverage([], [own])).toBe(true);
    expect(
      collectLimitNotices(
        selected(true, {
          ...provider,
          usageLimits: {
            ...source.accounts[0]!.usageLimits,
            windows: [],
            unavailable: {
              reason: "unsupported",
              message: "Sign in with Google to see Antigravity limits.",
            },
          },
        }),
      ),
    ).toEqual([]);
  },
);

it("uses the shared reading key for remote hub accounts without emails", () => {
  const remote: UsageLimitSourceSnapshot = {
    ...source,
    endpoint: "https://hub.example.test",
    accounts: [{ ...source.accounts[0]!, email: undefined }],
    hubAccountStates: [
      {
        id: "account.json",
        driver: "codex",
        disabled: false,
        unavailable: false,
        priority: 1,
        windows: [],
      },
    ],
  };
  expect(collectUsageAccountRows(presentations(remote))).toHaveLength(1);
  expect(collectUsageAccountRows(presentations(remote))[0]?.account?.key).toBe(
    collectLimitAccounts(presentations(remote))[0]?.key,
  );
});
it("formats balances and counts with locale grouping and at most two decimals", () => {
  expect(formatUsageNumber("62500.0000000000", "en-US")).toBe("62,500");
  expect(formatUsageNumber(12345.678, "de-DE")).toBe("12.345,68");
});

it.each([true, false])(
  "does not claim a hub has no accounts when its state list includes disabled=%s accounts",
  (disabled) => {
    expect(
      collectLimitNotices(
        presentations({
          ...source,
          accounts: [],
          unreadProviders: ["unread-test-provider"],
          hubAccountStates: [
            {
              id: "account.json",
              driver: "codex",
              disabled,
              unavailable: false,
              priority: 1,
              windows: [],
            },
          ],
        }),
      ),
    ).toEqual([]);
  },
);

it("keeps same-email Codex workspaces paired with their own limits, plan label and error state", () => {
  const snapshot: UsageLimitSourceSnapshot = {
    ...source,
    accounts: [
      {
        ...source.accounts[0]!,
        id: "personal.json",
        workspaceId: "ws-personal",
        plan: "ChatGPT Plus",
        usageLimits: {
          ...source.accounts[0]!.usageLimits,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 10 }],
        },
      },
      {
        ...source.accounts[0]!,
        id: "team.json",
        workspaceId: "ws-team",
        plan: "ChatGPT Business",
        usageLimits: {
          ...source.accounts[0]!.usageLimits,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 90 }],
        },
      },
    ],
    hubAccountStates: [
      {
        id: "personal.json",
        driver: "codex",
        email: "account@example.com",
        workspaceId: "ws-personal",
        disabled: false,
        unavailable: false,
        priority: 0,
        windows: [],
      },
      {
        id: "team.json",
        driver: "codex",
        email: "account@example.com",
        workspaceId: "ws-team",
        disabled: false,
        unavailable: true,
        priority: 0,
        status: "error",
        errorText: "Team workspace error",
        windows: [],
      },
    ],
  };
  const selected = presentations(snapshot);
  const rows = collectUsageAccountRows(selected);
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((row) => row.key)).size).toBe(2);
  const personal = rows.find((row) => row.state?.id === "personal.json")!;
  const team = rows.find((row) => row.state?.id === "team.json")!;
  expect(personal.account?.workspaceId).toBe("ws-personal");
  expect(team.account?.workspaceId).toBe("ws-team");
  expect(usageRowLimits(personal, 0).windows[0]?.usedPercent).toBe(10);
  expect(usageRowLimits(team, 0).windows[0]?.usedPercent).toBe(90);
  expect(personal.account?.plan).toBe("ChatGPT Plus");
  expect(team.account?.plan).toBe("ChatGPT Business");
  expect(personal.secondaryLabel).toBe("ws-perso");
  expect(team.secondaryLabel).toBe("ws-team");
  const samePlan = collectUsageAccountRows(
    presentations({
      ...snapshot,
      accounts: snapshot.accounts.map((account) => ({ ...account, plan: "ChatGPT Business" })),
    }),
  );
  expect(samePlan.map((row) => row.secondaryLabel)).toEqual(["ws-perso", "ws-team"]);
  expect(usageRowStatus(personal)).toBeNull();
  expect(usageRowStatus(team)).toBe("error");
  expect(rows.map((row) => row.account)).toEqual(collectLimitAccounts(selected));
});

it("labels only duplicate emails, without repeating a direct login or no-email hub name", () => {
  expect(collectUsageAccountRows(presentations(source))[0]?.secondaryLabel).toBeUndefined();
  const noEmail = collectUsageAccountRows(
    presentations({
      ...source,
      accounts: [{ ...source.accounts[0]!, email: undefined }],
      hubAccountStates: [
        {
          id: "account.json",
          driver: "codex",
          disabled: false,
          unavailable: false,
          priority: 0,
          windows: [],
        },
      ],
    }),
  );
  expect(noEmail).toHaveLength(1);
  expect(noEmail[0]?.name).toBe("account");
  expect(noEmail[0]?.secondaryLabel).toBeUndefined();
  const provider = {
    instanceId: ProviderInstanceId.make("personal"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "account@example.com", workspaceId: "ws-personal" },
    checkedAt: source.checkedAt,
    models: [],
    skills: [],
    slashCommands: [],
    usageLimits: source.accounts[0]!.usageLimits,
  } satisfies ServerProvider;
  const selected = (providers: readonly ServerProvider[]): LimitPresentations =>
    new Map([
      [
        EnvironmentId.make("mac"),
        { entry: { target: { label: "Mac" } }, serverConfig: { providers } },
      ],
    ]);
  expect(collectUsageAccountRows(selected([provider]))[0]?.secondaryLabel).toBeUndefined();
  const workspaces = collectUsageAccountRows(
    selected([
      provider,
      {
        ...provider,
        instanceId: ProviderInstanceId.make("team"),
        auth: { ...provider.auth, workspaceId: "ws-team" },
      },
    ]),
  );
  expect(workspaces.map((row) => row.secondaryLabel)).toEqual(["ws-perso", "ws-team"]);
});

it.each(["codex", "claudeAgent"] as const)(
  "never exposes the hidden email in %s workspace or fallback labels",
  (driver) => {
    const prefix = driver === "codex" ? "codex" : "claude";
    // Starts with the provider name: stripping the prefix first would leave most of the email.
    const email = `${prefix}.owner+usage@example.com`;
    const suffix = driver === "codex" ? "-pro" : "";
    const cases = [
      {
        id: `${prefix}-deadbeef-${email}${suffix}.json`,
        workspaceId: "11111111-personal",
        label: "11111111",
      },
      {
        id: `${prefix}-cafebabe-${email}${suffix}.json`,
        workspaceId: "22222222-team",
        label: "22222222",
      },
      {
        id: `${prefix}-bead1234-${email.toUpperCase()}${suffix}.JSON`,
        workspaceId: undefined,
        label: `bead1234${suffix}`,
      },
      { id: `${prefix}-${email}.json`, workspaceId: undefined, label: undefined },
      { id: `${prefix}-__${email}__-.json`, workspaceId: undefined, label: undefined },
      { id: `${email}-pro.json`, workspaceId: undefined, label: "pro" },
    ];
    const rows = collectUsageAccountRows(
      presentations({
        ...source,
        accounts: cases.map(({ id, workspaceId }) => ({
          ...source.accounts[0]!,
          id,
          driver: ProviderDriverKind.make(driver),
          email,
          workspaceId,
          plan: "Same plan",
        })),
        hubAccountStates: cases.map(({ id, workspaceId }) => ({
          id,
          driver,
          email,
          workspaceId,
          disabled: false,
          unavailable: false,
          priority: 0,
          windows: [],
        })),
      }),
    );
    expect(rows).toHaveLength(cases.length);
    for (const entry of cases) {
      const row = rows.find((row) => row.state?.id === entry.id)!;
      expect(row.secondaryLabel).toBe(entry.label);
      expect((row.secondaryLabel ?? "").toLowerCase()).not.toContain(email);
    }
    expect(
      new Set(rows.filter((row) => row.state?.workspaceId).map((row) => row.secondaryLabel)).size,
    ).toBe(2);
  },
);

it("host choice preserves every Mac's detailed rows and the freshest direct reading", () => {
  const cedar = EnvironmentId.make("cedar");
  const birch = EnvironmentId.make("birch");
  const choice = {
    version: 1 as const,
    environmentId: cedar,
    label: "Cedar Mac",
    savedAt: source.checkedAt,
  };
  const direct: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "account@example.com" },
    checkedAt: source.checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-12-04T12:01:00.000Z",
      windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 80 }],
    },
  };
  const fleet: LimitPresentations = new Map([
    [
      cedar,
      {
        entry: { target: { label: "Cedar Mac" } },
        serverConfig: { providers: [], mtalkUsageHost: choice, usageLimitSources: [source] },
      },
    ],
    [
      birch,
      {
        entry: { target: { label: "Birch Mac" } },
        serverConfig: {
          providers: [direct],
          mtalkUsageHost: choice,
          usageLimitSources: [
            {
              ...source,
              accounts: [],
              hubAccountStates: [
                {
                  id: "off",
                  email: "off@example.com",
                  driver: "codex",
                  priority: 1,
                  disabled: true,
                  unavailable: false,
                  windows: [],
                },
              ],
            },
          ],
        },
      },
    ],
  ]);
  const rows = collectUsageAccountRows(fleet);
  expect(rows).toHaveLength(2);
  expect(rows.map((row) => row.name).sort()).toEqual(["account@example.com", "off@example.com"]);
  const read = rows.find((row) => row.name === "account@example.com");
  expect(read?.account?.limits.windows?.[0]?.usedPercent).toBe(80);
});

it("groups cards independently of pools, omitting totals for one reading or only off/error accounts", () => {
  const snapshot = {
    ...source,
    accounts: [],
    hubAccountStates: [
      {
        id: "off",
        driver: "codex",
        email: "off@example.com",
        disabled: true,
        unavailable: false,
        priority: 2,
        windows: [],
      },
      {
        id: "error",
        driver: "codex",
        email: "error@example.com",
        disabled: false,
        unavailable: true,
        status: "error",
        priority: 1,
        windows: [],
      },
    ],
  } satisfies UsageLimitSourceSnapshot;
  const groups = collectUsageAccountGroups(presentations(snapshot), 0);
  expect(groups).toHaveLength(1);
  expect(groups[0]?.driver).toBe("codex");
  expect(groups[0]?.rows.map((row) => row.name)).toEqual(["off@example.com", "error@example.com"]);
  expect(groups[0]?.totals).toEqual([]);
  expect(collectUsageAccountGroups(presentations(source), 0)[0]?.totals).toEqual([]);
  const multiple = presentations({
    ...source,
    accounts: [
      source.accounts[0]!,
      { ...source.accounts[0]!, id: "two", email: "two@example.com" },
    ],
  });
  expect(collectUsageAccountGroups(multiple, 0)[0]?.totals).toEqual(
    collectLimitPools(collectLimitAccounts(multiple), 0)[0]?.windows,
  );
  expect(
    ["codex", "claudeAgent", "antigravity", "cursor", "grok", "http"].filter(isUsageCardDriver),
  ).toEqual(["codex", "claudeAgent", "antigravity"]);
});

it.each(["codex", "claudeAgent"] as const)(
  "suppresses off-account windows and reuses %s blocked session adjustments",
  (driver) => {
    const now = Date.parse(source.checkedAt);
    const session = {
      id: "session",
      kind: "session" as const,
      label: "Session",
      usedPercent: 20,
      resetsAt: "2026-12-04T14:00:00.000Z",
      windowDurationMins: 300,
    };
    const week = {
      id: driver === "codex" ? "weekly" : "seven_day",
      kind: "weekly" as const,
      label: "Weekly",
      usedPercent: 100,
      resetsAt: "2026-12-07T12:00:00.000Z",
    };
    const selected = presentations({
      ...source,
      accounts: [
        {
          ...source.accounts[0]!,
          driver: ProviderDriverKind.make(driver),
          usageLimits: {
            checkedAt: source.checkedAt,
            windows: [session, week],
            resetCredits: { availableCount: 1, nextCreditId: "test-credit" },
          },
        },
      ],
    });
    const row = collectUsageAccountRows(selected)[0]!;
    const adjusted = usageRowLimits(row, now);
    expect(adjusted.windows[0]).toEqual(
      collectLimitPools(collectLimitAccounts(selected), now)[0]?.windows[0]?.members[0]?.window,
    );
    expect(adjusted.windows[0]).toMatchObject({
      usedPercent: 100,
      resetsAt: week.resetsAt,
      windowDurationMins: undefined,
    });
    const off = usageRowLimits(
      {
        ...row,
        state: { id: "off", driver, disabled: true, unavailable: false, priority: 0, windows: [] },
      },
      now,
    );
    expect(off.windows).toEqual([]);
    expect(off.resetCredits).toBeUndefined();
    expect(row.account?.limits.windows[0]?.usedPercent).toBe(20);
    expect(
      usageRowLimits(
        {
          ...row,
          account: undefined,
          state: {
            id: "error",
            driver,
            disabled: false,
            unavailable: true,
            priority: 0,
            observedAt: source.checkedAt,
            windows: [session, week],
          },
        },
        now,
      ).windows[0]?.usedPercent,
    ).toBe(100);
    // Once both resets pass unread, the limits read as refilled rather than as last read.
    const later = Date.parse(week.resetsAt) + 60_000;
    expect(usageRowLimits(row, later).windows).toMatchObject([
      { usedPercent: 0, resetsAt: session.resetsAt },
      { usedPercent: 0, resetsAt: week.resetsAt },
    ]);
  },
);

it.each([
  [
    '{"type":"error","error":{"type":"rate_limit_error","message":"Try again later."},"request_id":"test-request"}',
    "Try again later.",
  ],
  ['{"message":"Sign in again."}', "Sign in again."],
  ['{"error":{"message":42},"message":"Top-level message"}', "Top-level message"],
  ['{"error":{"message":"  Nested message  "},"message":"Other"}', "Nested message"],
  ['{"error":{"message":""}}', '{"error":{"message":""}}'],
  ['{"error":', '{"error":'],
  ["Plain text error", "Plain text error"],
  ["null", "null"],
  ['"JSON string"', '"JSON string"'],
])("summarizes hub status %s without losing its raw error", (raw, expected) => {
  const state = {
    id: "account",
    driver: "codex" as const,
    disabled: false,
    unavailable: true,
    priority: 0,
    windows: [],
    statusMessage: raw,
  };
  const result = usageRowMessage(state);
  expect(result.message).toBe(expected);
  expect(result.fullError).toBe(expected === raw ? undefined : raw);
  expect(usageRowMessage({ ...state, errorText: raw }).fullError).toBe(raw);
  expect(usageRowMessage({ ...state, errorText: "Extra diagnostics" }).fullError).toBe(
    expected === raw ? "Extra diagnostics" : `${raw}\n\nExtra diagnostics`,
  );
});

it("keeps a hidden status message out of Full error", () => {
  const raw = JSON.stringify({ error: { message: "Rate limited" } });
  const state = { statusMessage: raw } as Parameters<typeof usageRowMessage>[0];
  expect(usageRowMessage(state, false).fullError).toBeUndefined();
  expect(usageRowMessage(state, true).fullError).toBe(raw);
});

it("offers management only when an account row comes from one hub", () => {
  const one = presentations(source);
  expect(collectUsageAccountRows(one)[0]?.hub).toMatchObject({
    environmentId: "mac",
    sourceId: "hub",
  });
  const two: LimitPresentations = new Map([
    [
      EnvironmentId.make("mac"),
      {
        entry: { target: { label: "Mac" } },
        serverConfig: {
          providers: [],
          usageLimitSources: [
            source,
            { ...source, id: UsageLimitSourceId.make("another"), endpoint: "http://another.test" },
          ],
        },
      },
    ],
  ]);
  expect(collectUsageAccountRows(two)[0]?.hub).toBeUndefined();
  expect(
    collectUsageAccountRows(presentations({ ...source, kind: "http" }))[0]?.hub,
  ).toBeUndefined();
});

it("names the Mac whose reading is shown and blames it only when its hub polls stopped", () => {
  const now = Date.parse("2026-12-04T12:00:00.000Z");
  const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(now - minutes * 60_000));
  const time = (iso: string) => iso.slice(11, 16);
  const native = (checkedAt: string) =>
    ({
      instanceId: ProviderInstanceId.make("claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", email: "same@example.com" },
      checkedAt,
      models: [],
      skills: [],
      slashCommands: [],
      usageLimits: {
        checkedAt,
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 25 }],
      },
    }) satisfies ServerProvider;
  const mac = (
    label: string,
    phase: string,
    providers: ServerProvider[],
    hub?: UsageLimitSourceSnapshot,
  ) =>
    [
      EnvironmentId.make(label),
      {
        entry: { target: { label } },
        connection: { phase },
        serverConfig: { providers, usageLimitSources: hub ? [hub] : [] },
      },
    ] as const;
  // The first-listed Mac is disconnected with an older reading; the newer one must be named.
  const fleet: LimitPresentations = new Map([
    mac("alpha", "disconnected", [native(at(120))]),
    mac("bravo", "connected", [native(at(20))]),
  ]);
  const row = collectUsageAccountRows(fleet)[0]!;
  expect(row.readBy?.label).toBe("bravo");
  // A native reading has no separate poll time, so an old one says only how old it is.
  expect(usageRowStaleNote(row, row.checkedAt, fleet, now, time)).toBe(`As of ${time(at(20))}`);

  const hub = (polled: string): UsageLimitSourceSnapshot => ({
    ...source,
    checkedAt: polled,
    hubAccountStates: [
      {
        id: "account.json",
        driver: "codex",
        email: "account@example.com",
        disabled: false,
        unavailable: false,
        priority: 0,
        observedAt: at(120),
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 25 }],
      },
    ],
    accounts: [],
  });
  const note = (polled: string) => {
    const hubFleet: LimitPresentations = new Map([mac("desk", "connected", [], hub(polled))]);
    const hubRow = collectUsageAccountRows(hubFleet)[0]!;
    return usageRowStaleNote(hubRow, usageRowLimits(hubRow, now).checkedAt, hubFleet, now, time);
  };
  // Polling normally while the hub's own reading is old (a failed read) is not a pause.
  expect(note(at(1))).toBe(`As of ${time(at(120))}`);
  expect(note(at(30))).toBe(
    `As of ${time(at(120))} · desk paused checking (locked, on battery or idle)`,
  );
});

it("shows all account holders and a gathered Mac's unreachable time even for a recent reading", () => {
  const host = EnvironmentId.make("host");
  const peer = EnvironmentId.make("peer");
  const now = DateTime.toEpochMillis(DateTime.makeUnsafe(source.checkedAt)) + 2 * 60_000;
  const since = DateTime.formatIso(DateTime.makeUnsafe(now - 30_000));
  const fleet: LimitPresentations = new Map([
    [
      host,
      {
        connection: { phase: "connected" },
        entry: { target: { label: "Host Mac" } },
        serverConfig: {
          providers: [],
          usageLimitSources: [
            {
              ...source,
              checkedAt: "2026-12-04T11:00:00Z",
              accounts: source.accounts.map((account) => ({
                ...account,
                usageLimits: { ...account.usageLimits, checkedAt: "2026-12-04T11:00:00Z" },
              })),
            },
          ],
          mtalkFleetUsage: {
            version: 1,
            gatheredAt: since,
            machines: [
              {
                environmentId: peer,
                label: "Peer Mac",
                readAt: source.checkedAt,
                providers: [],
                sources: [source],
                lastReachedAt: source.checkedAt,
                unreachableSince: since,
              },
            ],
          },
        },
      },
    ],
  ]);
  const row = collectUsageAccountRows(fleet)[0]!;
  expect(row.holders?.map((holder) => holder.label).sort()).toEqual(["Host Mac", "Peer Mac"]);
  const text = usageRowStaleNote(row, row.account!.limits.checkedAt, fleet, now, (iso) => iso);
  expect(text).toContain(`Peer Mac unreachable since ${since}`);
  expect(row.hub).toBeUndefined();

  const directlyConnected = new Map(fleet);
  directlyConnected.set(peer, {
    entry: { target: { label: "Peer Mac" } },
    connection: { phase: "connected" },
    serverConfig: { providers: [], usageLimitSources: [source] },
  });
  const directRow = collectUsageAccountRows(directlyConnected)[0]!;
  expect(directRow.reachability).toBeUndefined();
  expect(
    usageRowStaleNote(directRow, source.checkedAt, directlyConnected, now, (iso) => iso),
  ).toBeNull();
});

it("keeps Alice's ranked accounts ahead of team accounts even when blocked, with available and soonest-reset ties", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");
  const makeRow = (
    name: string,
    resetHours: number,
    usedPercent = 25,
    priority = 0,
  ): UsageAccountRow => ({
    key: `claudeAgent:${name}@example.com`,
    driver: "claudeAgent",
    name,
    account: undefined,
    sourceLabel: "Hub",
    checkedAt: "2026-12-04T12:00:00.000Z",
    state: {
      id: name,
      driver: "claudeAgent",
      email: `${name}@example.com`,
      disabled: false,
      unavailable: false,
      priority,
      observedAt: "2026-12-04T12:00:00.000Z",
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent,
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + resetHours * 3_600_000)),
        },
      ],
    },
  });
  const rows = [
    makeRow("team", 4, 100),
    makeRow("team1", 3),
    makeRow("team2", 2),
    makeRow("team3", 2, 25, 5),
    makeRow("alice1", 5, 100),
    makeRow("alice2", 1),
    makeRow("alice3", 2),
    makeRow("alice4", 3),
  ];
  const order = rows
    .filter((row) => row.name.startsWith("alice"))
    .map((row) => ({
      provider: row.driver,
      match: "exact" as const,
      value: row.key,
    }));
  const other = { provider: "codex", match: "exact" as const, value: "codex:alice" };
  const saved = [other, ...order, order[0]!];
  expect(sortUsageAccountRows(rows.toReversed(), saved, now).map((row) => row.name)).toEqual([
    "alice1",
    "alice2",
    "alice3",
    "alice4",
    "team3",
    "team2",
    "team1",
    "team",
  ]);
  expect(sortUsageAccountRows(rows, [], now).map((row) => row.name)).toEqual([
    "alice2",
    "team3",
    "alice3",
    "team2",
    "alice4",
    "team1",
    "team",
    "alice1",
  ]);
  // A spent model limit leaves the account serving other models.
  const modelSpent = makeRow("model", 5);
  const fableSpent: UsageAccountRow = {
    ...modelSpent,
    state: {
      ...modelSpent.state!,
      windows: [
        ...modelSpent.state!.windows!,
        { id: "seven_day_fable", kind: "weekly", label: "Fable", usedPercent: 100 },
      ],
    },
  };
  expect(
    sortUsageAccountRows([makeRow("team", 4, 100), fableSpent], [], now).map((row) => row.name),
  ).toEqual(["model", "team"]);
  expect(saved.filter((entry) => entry.provider !== "claudeAgent")).toEqual([other]);
  const moved = replaceUsageAccountOrder(saved, "claudeAgent", rows.toReversed());
  expect(moved[0]).toEqual(other);
  expect(sortUsageAccountRows(rows, moved, now)).toEqual(rows.toReversed());
  // Build a four-account pinned prefix through the same moves as the clients.
  let floating = sortUsageAccountRows(rows, [], now);
  let pinned: UsageAccountOrder = [];
  for (const [to, name] of ["alice1", "alice2", "alice3", "alice4"].entries()) {
    pinned = [
      ...moveUsageAccountOrder(
        pinned,
        floating,
        floating.findIndex((row) => row.name === name),
        to,
      ),
    ];
    floating = sortUsageAccountRows(rows, pinned, now);
  }
  expect(pinned.map((entry) => entry.value)).toEqual(order.map((entry) => entry.value));
  expect(floating.map((row) => row.name)).toEqual([
    "alice1",
    "alice2",
    "alice3",
    "alice4",
    "team3",
    "team2",
    "team1",
    "team",
  ]);
  const tailChanged = rows.map((row) => (row.name === "team1" ? makeRow("team1", 0.5) : row));
  expect(
    sortUsageAccountRows(tailChanged, pinned, now)
      .slice(4)
      .map((row) => row.name),
  ).toEqual(["team1", "team3", "team2", "team"]);
  const names = (saved: UsageAccountOrder) =>
    saved.map((entry) => entry.value.replace(/^claudeAgent:|@example\.com$/g, ""));
  expect(names(moveUsageAccountOrder(pinned, floating, 2, 1))).toEqual([
    "alice1",
    "alice3",
    "alice2",
    "alice4",
  ]);
  expect(names(moveUsageAccountOrder(pinned, floating, 7, 5))).toEqual([
    "alice1",
    "alice2",
    "alice3",
    "alice4",
    "team3",
    "team",
  ]);
  // A floating row moved into the ranked block must not push the last pinned row out.
  expect(names(moveUsageAccountOrder(pinned, floating, 4, 3))).toEqual([
    "alice1",
    "alice2",
    "alice3",
    "team3",
    "alice4",
  ]);
  expect(names(moveUsageAccountOrder(pinned, floating, 6, 1))).toEqual([
    "alice1",
    "team1",
    "alice2",
    "alice3",
    "alice4",
  ]);
  const hidden = {
    provider: "claudeAgent",
    match: "exact" as const,
    value: "sleeping-mac-account",
  };
  const patterns = [
    { provider: "claudeAgent", match: "wildcard" as const, value: "alice*" },
    { provider: "claudeAgent", match: "regex" as const, value: "^team" },
  ];
  const preserved = replaceUsageAccountOrder(
    [other, hidden, ...patterns, ...order],
    "claudeAgent",
    floating,
    4,
  );
  expect(preserved).toEqual([other, hidden, ...patterns, ...order]);
  // An unseen ranked account keeps its slot when visible accounts are reordered around it.
  const [first, second, ...rest] = order;
  expect(names(moveUsageAccountOrder([first!, hidden, second!, ...rest], floating, 2, 1))).toEqual([
    "alice1",
    "sleeping-mac-account",
    "alice3",
    "alice2",
    "alice4",
  ]);
  // Rows that join the ranked block stay ahead of unseen accounts they were never moved past.
  expect(names(moveUsageAccountOrder([first!, hidden], floating, 4, 0))).toEqual([
    "team3",
    "alice1",
    "sleeping-mac-account",
  ]);
  const codex = { ...rows[0]!, key: "codex:alice", driver: "codex" as const };
  expect(sortUsageAccountRows([codex, rows[0]!], [other], now).map((row) => row.driver)).toEqual([
    "claudeAgent",
    "codex",
  ]);
});
