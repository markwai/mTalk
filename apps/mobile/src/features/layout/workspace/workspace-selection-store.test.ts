import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as NodeModule from "node:module";
import { expect, it, vi } from "vite-plus/test";

const requireFromNative = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { getStateFromPath } = requireFromNative("@react-navigation/core") as {
  readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
};

const ENVIRONMENT_ID = "environment-1";
const MCP_THREAD_ID = "mcp:7b5c0f3e-2a41-4c8e-9d6b-1f2e3a4b5c6d";

vi.mock("react-native", () => ({
  AppState: { addEventListener: vi.fn() },
  Dimensions: { get: () => ({ width: 1180, height: 820 }) },
  Platform: { OS: "ios" },
}));
// The real createURL, configured as a development build with the dev scheme.
const expoLinking = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const packageJson = createRequire(import.meta.url).resolve("expo-linking/package.json");
  return {
    createURL: packageJson.replace(/package\.json$/, "build/createURL.js"),
    modulesCore: createRequire(packageJson).resolve("expo-modules-core"),
  };
});
vi.mock(expoLinking.modulesCore, () => ({
  Platform: { select: (options: { readonly ios?: unknown }) => options.ios },
}));
vi.mock("expo-constants", () => ({
  default: { executionEnvironment: "bare", expoConfig: { scheme: "mtalk-dev" } },
  ExecutionEnvironment: { Bare: "bare", Standalone: "standalone", StoreClient: "storeClient" },
}));
vi.mock("expo/internal/bundle-origin", () => ({ getBundleOrigin: () => null }));
vi.mock("expo-linking", () => import(expoLinking.createURL));
vi.mock("../../../persistence/imperative", () => ({
  loadPreferences: async () => ({
    workspaceSelections: { threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID } },
  }),
  savePreferencesPatch: async () => undefined,
}));
vi.mock("../../../native/native-layout-metrics", () => ({
  currentNativeLayoutMetrics: () => null,
  firstNativeLayoutMetrics: async () => null,
}));
vi.mock("../../../native/NativeWorkspaceColumns", () => ({
  NATIVE_METRICS_TIMEOUT_MS: 0,
  nativeWorkspaceColumnsSupportedFor: () => true,
}));
vi.mock("../../../lib/layout", () => ({ deriveLayout: () => ({ usesSplitView: true }) }));
// The environment catalog has not loaded yet, as on a cold start.
vi.mock("../../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: { isReady: false } },
}));
vi.mock("../../../state/presentation", () => ({ environmentPresentations: {} }));
vi.mock("../../../state/atom-registry", () => ({
  appAtomRegistry: { get: (atom: unknown) => atom },
}));
// The shell has loaded without a row for the chat: it leaves an idle subagent out.
vi.mock("../../../state/shell", () => ({
  environmentShell: { stateValueAtom: () => ({ removedAt: new Map() }) },
}));
vi.mock("../../../state/threads", () => ({
  environmentThreadShells: { environmentThreadIndexAtom: () => new Map() },
  startOpeningEnvironmentThread: vi.fn(),
}));

import {
  currentWorkspaceSelections,
  forgetWorkspaceSelections,
  recordWorkspaceSelections,
  launchWorkspaceURL,
  markWorkspaceThreadReopened,
  workspaceThreadReopening,
  leaveWorkspaceThreadPosition,
  workspaceThreadReturnPosition,
  forgetWorkspaceThread,
} from "./workspace-selection-store";

it("reopens a remembered chat whose id has reserved characters at that same chat", async () => {
  const url = await launchWorkspaceURL(1);
  expect(url).not.toBeNull();

  const state = getStateFromPath(url!.replace(/^mtalk-dev:\/\//, ""), {
    screens: { Thread: "threads/:environmentId/:threadId" },
  });

  expect(state?.routes.at(-1)).toMatchObject({
    name: "Thread",
    params: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
  });
});

it("keeps each window's chat when another window opens a different one", () => {
  const showing = (threadId: string) =>
    ({
      index: 1,
      routes: [
        { key: "home", name: "Home" },
        {
          key: `thread-${threadId}`,
          name: "Thread",
          params: { environmentId: ENVIRONMENT_ID, threadId },
        },
      ],
    }) as unknown as Parameters<typeof recordWorkspaceSelections>[0];

  recordWorkspaceSelections(showing("thread-a"), 1);
  recordWorkspaceSelections(showing("thread-b"), 2);
  recordWorkspaceSelections(showing("thread-b"));

  expect(currentWorkspaceSelections(1).threads?.threadId).toBe("thread-a");
  expect(currentWorkspaceSelections(2).threads?.threadId).toBe("thread-b");
  // The window used last is what the app saves and what a new window starts from.
  expect(currentWorkspaceSelections().threads?.threadId).toBe("thread-b");

  const environmentId = EnvironmentId.make(ENVIRONMENT_ID);
  const threadA = ThreadId.make("thread-a");
  const threadB = ThreadId.make("thread-b");
  markWorkspaceThreadReopened({ environmentId, threadId: threadA }, 1);
  markWorkspaceThreadReopened({ environmentId, threadId: threadB }, 2);
  const secondReopening = workspaceThreadReopening(environmentId, threadB, 2);
  const firstPosition = { rowId: "first-row", offsetWithinRow: 12, scrollOffset: 40 };
  const secondPosition = { rowId: "second-row", offsetWithinRow: 8, scrollOffset: 90 };
  leaveWorkspaceThreadPosition(environmentId, threadA, firstPosition, 1);
  leaveWorkspaceThreadPosition(environmentId, threadB, secondPosition, 2);
  expect(workspaceThreadReturnPosition(environmentId, threadA, 1)).toMatchObject(firstPosition);
  expect(workspaceThreadReturnPosition(environmentId, threadB, 2)).toMatchObject(secondPosition);
  expect(workspaceThreadReturnPosition(environmentId, threadA, 2)).toBeUndefined();
  forgetWorkspaceThread(environmentId, threadA, 1);
  expect(workspaceThreadReopening(environmentId, threadA, 1)).toBeNull();
  expect(workspaceThreadReopening(environmentId, threadB, 2)).toBe(secondReopening);
  expect(currentWorkspaceSelections(2).threads?.threadId).toBe("thread-b");
  forgetWorkspaceSelections(1);
  expect(currentWorkspaceSelections(1).threads?.threadId).toBe("thread-b");
});
