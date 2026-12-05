import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  heldMachinePickBlockReason,
  linkBothWays,
  machinePickAvailable,
  machinePickRows,
  type LinksAtSend,
  returnedMoveMessage,
} from "./machinePick.ts";

const laptop = EnvironmentId.make("env-laptop");
const studio = EnvironmentId.make("env-studio");
const box = EnvironmentId.make("env-box");
const vps = EnvironmentId.make("env-vps");
const codex = ProviderInstanceId.make("codex");

const option = (
  environmentId: EnvironmentId,
  label: string,
  extra: Partial<ThreadHandoffOption> = {},
): ThreadHandoffOption => ({
  environmentId,
  label,
  projectId: ProjectId.make(`project-${label}`),
  reason: null,
  moveWithMessage: true,
  ...extra,
});

const rowsFor = (overrides: Partial<Parameters<typeof machinePickRows>[0]> = {}) =>
  machinePickRows({
    source: { environmentId: laptop, label: "Laptop", machine: "laptop", movesWithMessage: true },
    linked: [option(studio, "Studio")],
    unlinked: [],
    machines: new Map([[studio, "desktop"]]),
    connected: new Map(),
    provider: { instanceId: codex, label: "Codex" },
    ...overrides,
  });

describe("machine pick rows", () => {
  it("lists the thread's machine first, then linked and linkable machines", () => {
    const rows = rowsFor({
      unlinked: [{ environmentId: box, label: "Box", machine: "server", blocked: null }],
      connected: new Map([[box, { movesWithMessage: true, providers: null }]]),
    });
    expect(rows.map((row) => [row.label, row.current, row.linksOnSend, row.reason])).toEqual([
      ["Laptop", true, false, null],
      ["Studio", false, false, null],
      ["Box", false, true, null],
    ]);
    expect(rows[1]?.machine).toBe("desktop");
    // A machine linked at send has no project yet, so it is asked for one at pick time.
    expect(rows[2]?.projectSelectionRequired).toBe(true);
  });

  it("greys out machines that cannot take the thread, with why", () => {
    const rows = rowsFor({
      linked: [
        option(studio, "Studio", { projectId: null, reason: "Not answering right now." }),
        // An older server leaves the field out.
        (({ moveWithMessage: _old, ...older }) => older)(option(vps, "VPS")),
      ],
      unlinked: [
        { environmentId: box, label: "Box", machine: "server", blocked: "no-address" },
        {
          environmentId: EnvironmentId.make("env-mini"),
          label: "Mini",
          machine: "desktop",
          blocked: "permission",
        },
      ],
      connected: new Map([
        [box, { movesWithMessage: true, providers: [{ instanceId: codex, enabled: true }] }],
        [EnvironmentId.make("env-mini"), { movesWithMessage: true, providers: null }],
      ]),
    });
    expect(rows.slice(1).map((row) => [row.label, row.reason])).toEqual([
      ["Studio", "Not answering right now."],
      ["VPS", "Update mTalk on VPS"],
      ["Box", "Laptop has no address for Box."],
      ["Mini", "This device cannot link these machines."],
    ]);
  });

  it("greys out a machine without the thread's provider, matched on its configured entry", () => {
    const rows = rowsFor({
      connected: new Map([
        [studio, { movesWithMessage: true, providers: [{ instanceId: codex, enabled: false }] }],
      ]),
    });
    expect(rows[1]?.reason).toBe("No Codex on Studio. Switch model first.");
    // Switching the model to one the machine has clears it.
    const switched = rowsFor({
      connected: new Map([
        [
          studio,
          {
            movesWithMessage: true,
            providers: [{ instanceId: ProviderInstanceId.make("claude"), enabled: true }],
          },
        ],
      ]),
      provider: { instanceId: ProviderInstanceId.make("claude"), label: "Claude" },
    });
    expect(switched[1]?.reason).toBeNull();
  });

  it("greys out a machine that cannot link back to the thread's", () => {
    const rows = rowsFor({
      unlinked: [
        { environmentId: box, label: "Box", machine: "server", blocked: "no-address-back" },
      ],
      connected: new Map([[box, { movesWithMessage: true, providers: null }]]),
    });
    expect(rows[2]?.reason).toBe("Box has no address for Laptop.");
  });

  it("greys out a machine that already links back with limited access, pointing to Settings", () => {
    const rows = rowsFor({
      unlinked: [
        { environmentId: box, label: "Box", machine: "server", blocked: "restricted-back" },
      ],
      connected: new Map([[box, { movesWithMessage: true, providers: null }]]),
    });
    expect(rows.at(-1)?.reason).toBe(
      "Box links to Laptop with limited access. Give it full access in Settings → Connections on Box.",
    );
  });

  it("greys out a machine whose provider lists models without the thread's", () => {
    const listed = (slugs: ReadonlyArray<string>) =>
      new Map([
        [
          studio,
          {
            movesWithMessage: true,
            providers: [
              { instanceId: codex, enabled: true, models: slugs.map((slug) => ({ slug })) },
            ],
          },
        ],
      ]);
    const provider = { instanceId: codex, label: "Codex", model: "gpt-5.5" };
    expect(rowsFor({ connected: listed(["gpt-5.4"]), provider })[1]?.reason).toBe(
      "No gpt-5.5 on Studio. Switch model first.",
    );
    expect(rowsFor({ connected: listed(["gpt-5.4", "gpt-5.5"]), provider })[1]?.reason).toBeNull();
    // One that lists no models takes any.
    expect(rowsFor({ connected: listed([]), provider })[1]?.reason).toBeNull();
    // A provider without a display name is named by its instance, never left blank.
    expect(
      rowsFor({
        connected: new Map([[studio, { movesWithMessage: true, providers: [] }]]),
        provider: { instanceId: codex, label: "" },
      })[1]?.reason,
    ).toBe("No codex on Studio. Switch model first.");
  });

  it("names this thread's machine when it is too old to move with a message", () => {
    const rows = rowsFor({
      source: {
        environmentId: laptop,
        label: "Laptop",
        machine: "laptop",
        movesWithMessage: false,
      },
    });
    expect(rows[1]?.reason).toBe("Update mTalk on Laptop");
  });

  it("keeps a machine whose project is still to choose pickable", () => {
    const rows = rowsFor({
      linked: [
        option(studio, "Studio", {
          projectId: null,
          reason: "Several projects there have this repository; pick one: a, b.",
          projectSelectionRequired: true,
        }),
      ],
    });
    expect(rows[1]).toMatchObject({ reason: null, projectSelectionRequired: true });
  });
});

describe("a held machine pick", () => {
  const pick = { environmentId: studio, label: "Studio" };

  it("blocks the send, keeping the pick, once the machine can no longer take the thread", () => {
    expect(heldMachinePickBlockReason(pick, rowsFor())).toBeNull();
    expect(heldMachinePickBlockReason(pick, null)).toBe("Checking Studio…");
    expect(heldMachinePickBlockReason(pick, rowsFor({ linked: [] }))).toBe(
      "Studio can no longer take this thread.",
    );
    expect(
      heldMachinePickBlockReason(
        pick,
        rowsFor({
          linked: [option(studio, "Studio", { projectId: null, reason: "The link expired." })],
        }),
      ),
    ).toBe("The link expired.");
    const choose = rowsFor({
      linked: [
        option(studio, "Studio", {
          projectId: null,
          reason: "pick one",
          projectSelectionRequired: true,
        }),
      ],
    });
    expect(heldMachinePickBlockReason(pick, choose)).toBe("Choose a project on Studio.");
    expect(
      heldMachinePickBlockReason({ ...pick, projectId: ProjectId.make("project-a") }, choose),
    ).toBeNull();
  });
});

describe("whether a started thread offers other machines", () => {
  const base = {
    canMove: true,
    sourceConnected: true,
    archived: false,
    awaitingAdoption: false,
    sideChat: false,
    subagent: false,
    handoff: null,
    failureDismissed: false,
    openMoveRequest: false,
  };

  it("offers them only when the thread can move and no other move is open", () => {
    expect(machinePickAvailable(base)).toBe(true);
    for (const blocked of [
      { canMove: false },
      { sourceConnected: false },
      { archived: true },
      { awaitingAdoption: true },
      { sideChat: true },
      { subagent: true },
      { openMoveRequest: true },
    ]) {
      expect(machinePickAvailable({ ...base, ...blocked })).toBe(false);
    }
    const failed = {
      state: "failed" as const,
      handoffId: "h1",
      environmentId: studio,
      label: "Studio",
      lastError: "No answer.",
    };
    expect(machinePickAvailable({ ...base, handoff: failed })).toBe(false);
    expect(machinePickAvailable({ ...base, handoff: failed, failureDismissed: true })).toBe(true);
    // A failed move whose message came back is retried by sending it again.
    expect(
      machinePickAvailable({
        ...base,
        handoff: {
          ...failed,
          message: { messageId: MessageId.make("m") },
        },
      }),
    ).toBe(true);
    expect(
      machinePickAvailable({
        ...base,
        handoff: { state: "pending", handoffId: "h2", environmentId: studio, label: "Studio" },
      }),
    ).toBe(false);
  });
});

describe("a failed move's message", () => {
  const message = {
    messageId: MessageId.make("message-1"),
    text: "Run it there.",
    attachments: [],
  };

  it("comes back with the pick it was sent with", () => {
    const failed = {
      state: "failed" as const,
      handoffId: "h1",
      environmentId: studio,
      label: "Studio",
      lastError: "No answer.",
      message,
      projectId: ProjectId.make("project-studio"),
    };
    expect(returnedMoveMessage(failed)).toEqual({
      handoffId: "h1",
      message,
      pick: { environmentId: studio, label: "Studio", projectId: "project-studio" },
    });
    // An uncertain move keeps its message.
    expect(
      returnedMoveMessage({
        state: "departing",
        handoffId: "h1",
        environmentId: studio,
        label: "Studio",
        message,
      }),
    ).toBeNull();
  });
});

describe("linking on send", () => {
  const steps = (unlinked = true) => {
    const calls: string[] = [];
    return {
      calls,
      linkThere:
        (answer: string | null = null) =>
        async () => {
          calls.push("link there");
          return answer;
        },
      linkBackNow:
        (answer: string | null = null) =>
        async () => {
          calls.push("link back");
          return answer;
        },
      unlinkThere: async () => {
        calls.push("unlink there");
        return unlinked;
      },
    };
  };
  const base = {
    restrictedBack: "Box links to Laptop with limited access.",
    leftThere: (failure: string) => `${failure} A link to Box was left.`,
  };
  /** Links as read at send, counting reads. */
  const readsAtSend = (links: LinksAtSend | string) => {
    const reads = { count: 0 };
    return { reads, readLinks: async () => (reads.count++, links) };
  };

  it("links there, then back, in that order", async () => {
    const run = steps();
    await expect(
      linkBothWays({
        ...base,
        ...readsAtSend({ linkedThere: false, linkBack: null }),
        linkThere: run.linkThere(),
        linkBackNow: run.linkBackNow(),
        unlinkThere: run.unlinkThere,
      }),
    ).resolves.toBeNull();
    expect(run.calls).toEqual(["link there", "link back"]);
  });

  it("undoes the link it made there when the link back fails", async () => {
    const run = steps();
    await expect(
      linkBothWays({
        ...base,
        ...readsAtSend({ linkedThere: false, linkBack: null }),
        linkThere: run.linkThere(),
        linkBackNow: run.linkBackNow("Box refused the code."),
        unlinkThere: run.unlinkThere,
      }),
    ).resolves.toBe("Box refused the code.");
    expect(run.calls).toEqual(["link there", "link back", "unlink there"]);
  });

  it("says a link was left when undoing it fails", async () => {
    const run = steps(false);
    await expect(
      linkBothWays({
        ...base,
        ...readsAtSend({ linkedThere: false, linkBack: null }),
        linkThere: run.linkThere(),
        linkBackNow: run.linkBackNow("Box refused the code."),
        unlinkThere: run.unlinkThere,
      }),
    ).resolves.toBe("Box refused the code. A link to Box was left.");
  });

  it("never undoes a link there that the links read at send already show", async () => {
    const run = steps();
    const read = readsAtSend({ linkedThere: true, linkBack: null });
    await expect(
      linkBothWays({
        ...base,
        ...read,
        linkThere: run.linkThere(),
        linkBackNow: run.linkBackNow("Box refused the code."),
        unlinkThere: run.unlinkThere,
      }),
    ).resolves.toBe("Box refused the code.");
    expect(read.reads.count).toBe(1);
    expect(run.calls).toEqual(["link back"]);
  });

  it("links nothing when the links cannot be read at send", async () => {
    const run = steps();
    await expect(
      linkBothWays({
        ...base,
        ...readsAtSend("Box did not answer."),
        linkThere: run.linkThere(),
        linkBackNow: run.linkBackNow(),
        unlinkThere: run.unlinkThere,
      }),
    ).resolves.toBe("Box did not answer.");
    expect(run.calls).toEqual([]);
  });

  it("never raises an existing link back, and needs none when it is full access", async () => {
    for (const access of ["read-only", "approval-required"]) {
      const run = steps();
      await expect(
        linkBothWays({
          ...base,
          ...readsAtSend({ linkedThere: false, linkBack: { access } }),
          linkThere: run.linkThere(),
          linkBackNow: run.linkBackNow(),
          unlinkThere: run.unlinkThere,
        }),
      ).resolves.toBe("Box links to Laptop with limited access.");
      expect(run.calls).toEqual([]);
    }
    const run = steps();
    await expect(
      linkBothWays({
        ...base,
        ...readsAtSend({ linkedThere: false, linkBack: { access: "full-access" } }),
        linkThere: run.linkThere(),
        linkBackNow: run.linkBackNow(),
        unlinkThere: run.unlinkThere,
      }),
    ).resolves.toBeNull();
    expect(run.calls).toEqual(["link there"]);
  });
});
