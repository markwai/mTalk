import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId, UsageLimitSourceId, type HubRoutingSnapshot } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { AdvancedSettings } from "../../components/settings/AdvancedSettings";
import { FoldedSettingsSection } from "../../components/settings/FoldedSettingsSection";
import { HubRoutingSettings } from "./HubRouting";
import { usageSourceAtoms } from "./state";

const ENV_ID = EnvironmentId.make("env-test-1");
const SOURCE_ID = UsageLimitSourceId.make("cliproxy-127.0.0.1-8318");

const mock = vi.hoisted(() => ({
  snapshot: null as HubRoutingSnapshot | null,
  savedInputs: [] as unknown[],
  ranInputs: [] as unknown[],
  markPriority: 1000,
  onSaveInFlight: null as (() => Promise<void>) | null,
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (atom === "config") {
      return {
        mtalkHubRouting: true,
        mtalkHubRoutingRegex: true,
        usageLimitSources: [
          {
            id: SOURCE_ID,
            kind: "cliproxy",
            label: "Claude hub",
            checkedAt: "2026-12-10T20:00:00.000Z",
            accounts: [],
            hubAccountStates: [
              {
                id: "mark.json",
                driver: "claudeAgent",
                email: "markw90@gmail.com",
                disabled: false,
                priority: mock.markPriority,
                unavailable: false,
                windows: [],
              },
              {
                id: "dev.json",
                driver: "claudeAgent",
                email: "dev1@example.com",
                disabled: false,
                priority: 990,
                unavailable: false,
                windows: [],
              },
            ],
          },
        ],
      };
    }
    return true;
  },
}));

vi.mock("../../state/entities", () => ({ useServerConfigs: () => new Map() }));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => "config",
  },
}));

vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => ENV_ID,
  usePrimaryEnvironment: () => ({ environmentId: ENV_ID, label: "Mac" }),
}));

vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: () => "24-hour",
  usePrimarySettingsAvailable: () => true,
  useUpdateEnvironmentSettings: () => vi.fn(),
}));

vi.mock("../../hooks/useNowMinute", () => ({
  useNowMinute: () => "2026-12-10T20:05",
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    if (command === usageSourceAtoms.hubRoutingGet) {
      return async () => ({ _tag: "Success" as const, value: mock.snapshot! });
    }
    if (command === usageSourceAtoms.hubRoutingSave) {
      return async (args: { input: unknown }) => {
        mock.savedInputs.push(args.input);
        if (mock.onSaveInFlight) {
          await mock.onSaveInFlight();
        }
        const input = args.input as HubRoutingSnapshot["policy"];
        mock.snapshot = {
          ...mock.snapshot!,
          source: "fleet",
          policy: {
            version: 1,
            enabled: input.enabled,
            tiers: input.tiers,
            fableReserve: input.fableReserve,
            savedAt: "2026-12-10T20:06:00.000Z",
          },
        };
        return { _tag: "Success" as const, value: mock.snapshot };
      };
    }
    return async (args: { input: unknown }) => {
      mock.ranInputs.push(args.input);
      return { _tag: "Success" as const, value: mock.snapshot! };
    };
  },
}));

it("renders tier match preview, warns on zero-match patterns, and saves routing policy", async () => {
  mock.savedInputs = [];
  mock.ranInputs = [];
  mock.markPriority = 1000;
  mock.onSaveInFlight = null;
  mock.snapshot = {
    policy: {
      version: 1,
      enabled: true,
      tiers: { claude: ["mark*"], codex: [] },
      fableReserve: true,
      savedAt: "2026-12-10T20:00:00.000Z",
    },
    source: "fleet",
    fleetConnected: true,
    writable: true,
    paused: false,
    devServerBlocked: false,
    hubs: [
      {
        sourceId: SOURCE_ID,
        label: "Claude hub",
        url: "http://127.0.0.1:8318",
        eligible: true,
        lastRunAt: "2026-12-10T20:01:00.000Z",
        appliedPolicySavedAt: "2026-12-10T20:00:00.000Z",
        warnings: [],
        accounts: [],
      },
    ],
  };

  await using _screen = await render(
    <AdvancedSettings targetIds={["usage-providers"]} preserveContent>
      <FoldedSettingsSection id="usage-providers" title="Usage sources" preserveContent>
        <HubRoutingSettings environmentId={ENV_ID} readOnly={false} />
      </FoldedSettingsSection>
    </AdvancedSettings>,
  );

  const advanced = page.getByRole("button", { name: "Advanced" });
  await advanced.click();
  const fold = page.getByRole("button", { name: "Usage sources" });
  await fold.click();
  await expect.element(page.getByText("Matches: markw90@gmail.com")).toBeVisible();
  await expect.element(page.getByText(/dev1@example\.com/)).toBeVisible();

  const claudeInput = page.getByLabelText("Add Claude tiers pattern");
  await claudeInput.fill("typo*");
  await fold.click();
  await expect.element(claudeInput).not.toBeVisible();
  await fold.click();
  await expect.element(claudeInput).toHaveValue("typo*");
  await advanced.click();
  await expect.element(claudeInput).not.toBeVisible();
  await advanced.click();
  await expect.element(claudeInput).toHaveValue("typo*");
  await page.getByRole("button", { name: "Add tier" }).first().click();

  await expect.element(page.getByText("Matches 0 accounts on this Mac")).toBeVisible();

  await page.getByRole("button", { name: "Save routing policy" }).click();
  await expect
    .element(page.getByText("Saved to fleet config repo and applied locally."))
    .toBeVisible();

  expect(mock.savedInputs).toEqual([
    {
      enabled: true,
      tiers: { claude: ["mark*", "typo*"], codex: [] },
      fableReserve: true,
    },
  ]);
});

it("keeps Save confirmation and clears dirty when hubAccountStates updates while Save is in flight", async () => {
  mock.savedInputs = [];
  mock.ranInputs = [];
  mock.markPriority = 1000;
  mock.snapshot = {
    policy: {
      version: 1,
      enabled: true,
      tiers: { claude: ["mark*"], codex: [] },
      fableReserve: true,
      savedAt: "2026-12-10T20:00:00.000Z",
    },
    source: "fleet",
    fleetConnected: true,
    writable: true,
    paused: false,
    devServerBlocked: false,
    hubs: [
      {
        sourceId: SOURCE_ID,
        label: "Claude hub",
        url: "http://127.0.0.1:8318",
        eligible: true,
        lastRunAt: "2026-12-10T20:01:00.000Z",
        appliedPolicySavedAt: "2026-12-10T20:00:00.000Z",
        warnings: [],
        accounts: [],
      },
    ],
  };

  await using screen = await render(<HubRoutingSettings environmentId={ENV_ID} readOnly={false} />);

  // Simulate the server pushing a hubAccountStates update mid-save before Save RPC resolves.
  mock.onSaveInFlight = async () => {
    mock.markPriority = 990;
    await screen.rerender(<HubRoutingSettings environmentId={ENV_ID} readOnly={false} />);
  };

  const claudeInput = page.getByLabelText("Add Claude tiers pattern");
  await claudeInput.fill("dev*");
  await page.getByRole("button", { name: "Add tier" }).first().click();

  const saveButton = page.getByRole("button", { name: "Save routing policy" });
  await expect.element(saveButton).toBeEnabled();
  await saveButton.click();

  await expect
    .element(page.getByText("Saved to fleet config repo and applied locally."))
    .toBeVisible();
  await expect.element(saveButton).toBeDisabled();
  mock.onSaveInFlight = null;
});

it("previews /regex/ patterns and blocks adding invalid regexes", async () => {
  mock.savedInputs = [];
  mock.ranInputs = [];
  mock.snapshot = {
    policy: {
      version: 1,
      enabled: true,
      tiers: { claude: ["/^markw90@/"], codex: [] },
      fableReserve: true,
      savedAt: "2026-12-10T20:00:00.000Z",
    },
    source: "fleet",
    fleetConnected: true,
    writable: true,
    paused: false,
    devServerBlocked: false,
    hubs: [
      {
        sourceId: SOURCE_ID,
        label: "Claude hub",
        url: "http://127.0.0.1:8318",
        eligible: true,
        lastRunAt: "2026-12-10T20:01:00.000Z",
        appliedPolicySavedAt: "2026-12-10T20:00:00.000Z",
        warnings: [],
        accounts: [],
      },
    ],
  };

  await using _screen = await render(
    <HubRoutingSettings environmentId={ENV_ID} readOnly={false} />,
  );

  await expect.element(page.getByText("Matches: markw90@gmail.com")).toBeVisible();
  const claudeInput = page.getByLabelText("Add Claude tiers pattern");
  const saveButton = page.getByRole("button", { name: "Save routing policy" });
  // Make the form dirty first, then enter an invalid draft and confirm Save is also blocked.
  await claudeInput.fill("dev*");
  await page.getByRole("button", { name: "Add tier" }).first().click();
  await expect.element(saveButton).toBeEnabled();

  await claudeInput.fill("/[unclosed/");
  await expect.element(page.getByRole("button", { name: "Add tier" }).first()).toBeDisabled();
  await expect.element(saveButton).toBeDisabled();
  await expect.element(page.getByText("Invalid regular expression.")).toBeVisible();
});

it("resets unsaved routing drafts when switching to another environment", async () => {
  mock.savedInputs = [];
  mock.ranInputs = [];
  mock.snapshot = {
    policy: {
      version: 1,
      enabled: true,
      tiers: { claude: ["mark*"], codex: [] },
      fableReserve: true,
      savedAt: "2026-12-10T20:00:00.000Z",
    },
    source: "local",
    fleetConnected: false,
    writable: true,
    paused: false,
    devServerBlocked: false,
    hubs: [],
  };

  await using screen = await render(<HubRoutingSettings environmentId={ENV_ID} readOnly={false} />);
  const claudeInput = page.getByLabelText("Add Claude tiers pattern");
  await claudeInput.fill("unsaved-mac-a*");
  await page.getByRole("button", { name: "Add tier" }).first().click();
  await expect.element(page.getByText("unsaved-mac-a*")).toBeVisible();

  await screen.rerender(
    <HubRoutingSettings environmentId={EnvironmentId.make("env-test-2")} readOnly={false} />,
  );
  await expect.element(page.getByText("unsaved-mac-a*")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Save routing policy" })).toBeDisabled();
});
