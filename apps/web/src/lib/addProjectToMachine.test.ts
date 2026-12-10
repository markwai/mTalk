import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const runtimeMocks = vi.hoisted(() => ({
  executeAtomQuery: vi.fn(),
  runAtomCommand: vi.fn(),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original()),
  executeAtomQuery: runtimeMocks.executeAtomQuery,
  runAtomCommand: runtimeMocks.runAtomCommand,
}));
vi.mock("../components/sourceControlAppAccessToast", () => ({
  suggestAppAccessForRemote: vi.fn(),
}));

import { addProjectToMachine, withDecodedBom } from "./addProjectToMachine";

beforeEach(() => {
  runtimeMocks.executeAtomQuery.mockReset();
  runtimeMocks.runAtomCommand.mockReset();
});

describe("withDecodedBom", () => {
  it.each([
    ["restores a BOM the read decoded away", "FOO=bar\n", 11, "\uFEFFFOO=bar\n"],
    ["leaves text without a BOM alone", "FOO=bar\n", 8, "FOO=bar\n"],
    ["counts multi-byte characters as bytes", "KEY=é€\n", 10, "KEY=é€\n"],
  ])("%s", (_name, contents, byteLength, expected) => {
    expect(withDecodedBom({ contents, byteLength })).toBe(expected);
  });
});

describe("addProjectToMachine", () => {
  it("returns immediately without copying ignored files when the server attaches an existing checkout", async () => {
    const returnedProjectId = ProjectId.make("existing-project");
    runtimeMocks.executeAtomQuery.mockResolvedValue({
      _tag: "Success",
      value: { contents: "SECRET=1\n", byteLength: 9, truncated: false },
    });
    runtimeMocks.runAtomCommand.mockResolvedValue({
      _tag: "Success",
      value: {
        projectId: returnedProjectId,
        cwd: "/Users/markwai/Documents/pkmn-sleep",
        remoteUrl: "https://github.com/markwai/pkmn-sleep",
        repository: null,
        existingCheckout: true,
      },
    });

    const projectId = await addProjectToMachine(
      {
        source: {
          environmentId: EnvironmentId.make("env-1"),
          cwd: "/Users/markwai/Documents/pkmn-sleep",
        },
        subdirectory: "",
        target: { environmentId: EnvironmentId.make("env-2"), label: "M2 MacBook Pro" },
        projectId: ProjectId.make("requested-project"),
        title: "pkmn-sleep",
        remoteUrl: "https://github.com/markwai/pkmn-sleep",
        destinationPath: "~/Documents/pkmn-sleep",
        files: [".env"],
      },
      { waitUntilReady: true },
    );

    expect(projectId).toBe(returnedProjectId);
    // Only startProjectClone runs; writeFile is never called on an existing checkout.
    expect(runtimeMocks.runAtomCommand).toHaveBeenCalledTimes(1);
  });
});
