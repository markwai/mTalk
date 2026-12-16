import "~/index.css";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  EnvironmentId,
  UsageLimitSourceId,
  type HubRoutingSaveInput,
  type HubRoutingSnapshot,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { render } from "../../../test/render";
import { AdvancedSettings } from "../../components/settings/AdvancedSettings";
import { FoldedSettingsSection } from "../../components/settings/FoldedSettingsSection";
import { HubRoutingSettingsView, type HubRoutingConfig } from "./HubRouting";

const ENV_ID = EnvironmentId.make("env-test-1");
const SOURCE_ID = UsageLimitSourceId.make("cliproxy-127.0.0.1-8318");

const hubConfig = (markPriority: number): HubRoutingConfig => ({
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
          email: "mark1@example.com",
          disabled: false,
          priority: markPriority,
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
});

const fleetHub = {
  sourceId: SOURCE_ID,
  label: "Claude hub",
  url: "http://127.0.0.1:8318",
  eligible: true,
  lastRunAt: "2026-12-10T20:01:00.000Z",
  appliedPolicySavedAt: "2026-12-10T20:00:00.000Z",
  warnings: [],
  accounts: [],
} satisfies HubRoutingSnapshot["hubs"][number];

const routingSnapshot = (
  claude: ReadonlyArray<string>,
  overrides: Partial<HubRoutingSnapshot> = {},
): HubRoutingSnapshot => ({
  policy: {
    version: 1,
    enabled: true,
    tiers: { claude, codex: [] },
    fableReserve: true,
    savedAt: "2026-12-10T20:00:00.000Z",
  },
  source: "fleet",
  fleetConnected: true,
  writable: true,
  paused: false,
  devServerBlocked: false,
  hubs: [fleetHub],
  ...overrides,
});

/** Serves one Mac's routing snapshot and records what the settings save. */
function harness(initial: HubRoutingSnapshot) {
  let snapshot = initial;
  const state = {
    savedInputs: [] as HubRoutingSaveInput[],
    markPriority: 1000,
    onSaveInFlight: null as (() => Promise<void>) | null,
  };
  const commands = {
    load: async () => AsyncResult.success(snapshot),
    save: async ({ input }: { readonly input: HubRoutingSaveInput }) => {
      state.savedInputs.push(input);
      await state.onSaveInFlight?.();
      snapshot = {
        ...snapshot,
        source: "fleet",
        policy: {
          version: 1,
          enabled: input.enabled,
          tiers: input.tiers,
          fableReserve: input.fableReserve,
          savedAt: "2026-12-10T20:06:00.000Z",
        },
      };
      return AsyncResult.success(snapshot);
    },
    run: async () => AsyncResult.success(snapshot),
  };
  const view = (environmentId = ENV_ID) => (
    <HubRoutingSettingsView
      environmentId={environmentId}
      readOnly={false}
      config={hubConfig(state.markPriority)}
      canManage
      commands={commands}
      updateSettings={() => {}}
      timestampFormat="24-hour"
      clockMinute="2026-12-10T20:05"
    />
  );
  return { state, view };
}

it("renders tier match preview, warns on zero-match patterns, and saves routing policy", async () => {
  const { state, view } = harness(routingSnapshot(["mark*"]));

  await using _screen = await render(
    <AdvancedSettings targetIds={["usage-providers"]} keepsState>
      <FoldedSettingsSection id="usage-providers" title="Usage sources" preserveContent>
        {view()}
      </FoldedSettingsSection>
    </AdvancedSettings>,
  );

  const advanced = page.getByRole("button", { name: "Advanced" });
  await advanced.click();
  const fold = page.getByRole("button", { name: "Usage sources" });
  await fold.click();
  await expect.element(page.getByText("Matches: mark1@example.com")).toBeVisible();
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

  expect(state.savedInputs).toEqual([
    {
      enabled: true,
      tiers: { claude: ["mark*", "typo*"], codex: [] },
      fableReserve: true,
    },
  ]);
});

it("keeps Save confirmation and clears dirty when hubAccountStates updates while Save is in flight", async () => {
  const { state, view } = harness(routingSnapshot(["mark*"]));

  await using screen = await render(view());

  // Simulate the server pushing a hubAccountStates update mid-save before Save RPC resolves.
  state.onSaveInFlight = async () => {
    state.markPriority = 990;
    await screen.rerender(view());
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
});

it("previews /regex/ patterns and blocks adding invalid regexes", async () => {
  const { view } = harness(routingSnapshot(["/^mark1@/"]));

  await using _screen = await render(view());

  await expect.element(page.getByText("Matches: mark1@example.com")).toBeVisible();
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
  const { view } = harness(
    routingSnapshot(["mark*"], { source: "local", fleetConnected: false, hubs: [] }),
  );

  await using screen = await render(view());
  const claudeInput = page.getByLabelText("Add Claude tiers pattern");
  await claudeInput.fill("unsaved-mac-a*");
  await page.getByRole("button", { name: "Add tier" }).first().click();
  await expect.element(page.getByText("unsaved-mac-a*")).toBeVisible();

  await screen.rerender(view(EnvironmentId.make("env-test-2")));
  await expect.element(page.getByText("unsaved-mac-a*")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Save routing policy" })).toBeDisabled();
});
