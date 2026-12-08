import type { CommandId, OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as Context from "effect/Context";

// The orchestrator checks this under the target's command lock, after receipt replay.
export const WorkstreamDispatchGuard = Context.Reference<
  | {
      commandId: CommandId;
      check: (shell: OrchestrationV2ThreadShell | null) => string | undefined;
    }
  | undefined
>("mtalk/WorkstreamDispatchGuard", { defaultValue: () => undefined });
