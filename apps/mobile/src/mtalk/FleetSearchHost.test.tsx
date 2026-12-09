import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { ConfirmDialogRequest } from "../components/ui/Dialog.types";

const state = vi.hoisted(() => ({
  presentations: new Map<string, unknown>(),
  writerId: "laptop" as string | null,
  status: null as unknown,
  confirms: [] as ConfirmDialogRequest[],
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../components/ui/AppText", () => ({
  AppText: (props: { children: ReactNode; accessibilityRole?: string }) => (
    <span role={props.accessibilityRole}>{props.children}</span>
  ),
}));
vi.mock("../components/ui/Button", () => ({
  Button: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button type="button" disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../components/ui/Dialog", () => ({
  confirm: (request: ConfirmDialogRequest) => {
    state.confirms.push(request);
  },
}));
vi.mock("../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: "presentations" },
}));
vi.mock("./fleetState", () => ({
  searchHostWriterAtom: "writer",
  mtalkFleetEnvironment: {
    statusCommand: "status",
    setSearchHost: { label: "set", permissionAtom: () => "allowed" },
    clearSearchHost: { label: "clear", permissionAtom: () => "allowed" },
  },
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === "presentations" ? state.presentations : atom === "writer" ? state.writerId : true,
}));
const commands = new Map<string, (value: unknown) => Promise<unknown>>();
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    const name =
      typeof command === "string" ? command : (command as { readonly label: string }).label;
    const existing = commands.get(name);
    if (existing) return existing;
    const run = async (value: unknown) => {
      state.calls.push({ command: name, value });
      return name === "status"
        ? { _tag: "Success", value: state.status }
        : { _tag: "Success", value: null };
    };
    commands.set(name, run);
    return run;
  },
}));

import { FleetSearchHostSummary, FleetSearchHostToggle } from "./FleetSearchHost";

const choice = (environmentId: string | null, automatic?: boolean) => ({
  version: 1,
  environmentId,
  label: environmentId === null ? null : `${environmentId} Mac`,
  savedAt: "2026-12-08T00:00:00.000Z",
  ...(automatic ? { automatic: true } : {}),
});
const mac = (phase: string, host: string | null, automatic?: boolean) => ({
  connection: { phase },
  serverConfig: { mtalkSearchHost: choice(host, automatic) },
});
const peer = (environmentId: string, overrides: Record<string, unknown> = {}) => ({
  environmentId,
  label: `${environmentId} Mac`,
  reachable: true,
  isLocal: false,
  lastSyncedAt: "2026-12-08T00:00:00.000Z",
  lastError: null,
  threadCount: 2,
  itemCount: 40,
  oldestItemAt: "2026-11-01T00:00:00.000Z",
  ...overrides,
});

async function mount(node: ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.confirms = [];
  state.calls = [];
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(node));
  return {
    container,
    rerender: (next: ReactNode) => act(async () => root.render(next)),
    unmount: () => act(() => root.unmount()),
  };
}

const button = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll("button")].find((element) => element.textContent === label);

it("offers the toggle only to a Mac that can save the host, and confirms a switch", async () => {
  state.presentations = new Map([
    ["laptop", mac("connected", "host")],
    ["host", mac("connected", "host")],
  ]);
  state.writerId = null;
  const readOnly = await mount(
    <FleetSearchHostToggle environmentId={"laptop" as never} label="Laptop Mac" />,
  );
  expect(button(readOnly.container, "Make search host")).toBeUndefined();
  await readOnly.unmount();

  state.writerId = "laptop";
  const view = await mount(
    <FleetSearchHostToggle environmentId={"laptop" as never} label="Laptop Mac" />,
  );
  await act(async () => button(view.container, "Make search host")?.click());
  expect(state.calls.some((call) => call.command === "set")).toBe(false);
  expect(state.confirms).toHaveLength(1);
  expect(state.confirms[0]?.message).toContain("host Mac stops mirroring the other Macs");
  expect(state.confirms[0]?.message).toContain("Laptop Mac starts mirroring them");
  await act(async () => state.confirms[0]?.onConfirm());
  expect(state.calls.find((call) => call.command === "set")?.value).toEqual({
    environmentId: "laptop",
    input: { environmentId: "laptop" },
  });
  await view.unmount();
});

it("saves a first search host without asking", async () => {
  state.presentations = new Map([["laptop", mac("connected", null)]]);
  state.writerId = "laptop";
  const view = await mount(
    <FleetSearchHostToggle environmentId={"laptop" as never} label="Laptop Mac" />,
  );
  await act(async () => button(view.container, "Make search host")?.click());
  expect(state.confirms).toHaveLength(0);
  expect(state.calls.some((call) => call.command === "set")).toBe(true);
  await view.unmount();
});

it("shows each mirrored Mac's last sync and reach, and confirms clearing", async () => {
  state.presentations = new Map([
    ["laptop", mac("connected", "host")],
    ["host", mac("connected", "host")],
  ]);
  state.writerId = "laptop";
  state.status = {
    isSearchHost: true,
    peers: [peer("host", { isLocal: true }), peer("laptop", { reachable: false })],
  };
  const view = await mount(<FleetSearchHostSummary />);
  const text = view.container.textContent ?? "";
  expect(text).toContain("laptop Mac: 42 rows · asleep");
  expect(text).toContain(`Synced ${new Date("2026-12-08T00:00:00.000Z").toLocaleString()}`);
  expect(text).toContain(
    `mirrored back to ${new Date("2026-11-01T00:00:00.000Z").toLocaleDateString()}`,
  );

  await act(async () => button(view.container, "Use automatic")?.click());
  expect(state.calls.some((call) => call.command === "clear")).toBe(false);
  expect(state.confirms[0]).toMatchObject({ confirmText: "Use automatic" });
  await act(async () => state.confirms[0]?.onConfirm());
  expect(state.calls.find((call) => call.command === "clear")?.value).toEqual({
    environmentId: "laptop",
    input: undefined,
  });

  // A new automatic host shows (automatic) and hides the Use automatic button.
  state.status = { isSearchHost: false, peers: [] };
  state.presentations = new Map([
    ["laptop", mac("connected", "other", true)],
    ["other", mac("connected", "other", true)],
  ]);
  await view.rerender(<FleetSearchHostSummary />);
  expect(view.container.textContent).toContain("Search host: other Mac (automatic)");
  expect(button(view.container, "Use automatic")).toBeUndefined();
  expect(view.container.textContent).not.toContain("laptop Mac: 42 rows");
  expect(state.calls.filter((call) => call.command === "status").at(-1)?.value).toEqual({
    environmentId: "other",
    input: {},
  });
  await view.unmount();
});
