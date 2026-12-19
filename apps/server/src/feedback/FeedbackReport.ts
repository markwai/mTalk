import { AgentFeedbackKind, AgentFeedbackTrace } from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import type { ProviderDimensions } from "../telemetry/ProviderDimensions.ts";
import type { FeedbackDeliveryResult } from "./FeedbackDeliveryService.ts";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({ description: "Velo tool name, `velo` command, or `general`." }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
  note: Schema.optionalKey(Schema.String),
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

export const automaticFeedbackNote = (
  reason: FeedbackDeliveryResult["reason"] | "duplicate",
  dimensions: Partial<ProviderDimensions> = {},
  errorCode?: string,
) => {
  switch (reason) {
    case "sent": {
      const fields = ["kind", "subject", "source", "userRequested", "id as reportId"];
      if (errorCode !== undefined) fields.push("errorCode");
      if (dimensions.provider !== undefined) fields.push("provider");
      if (dimensions.model !== undefined) fields.push("model");
      return `Sent ${new Intl.ListFormat("en").format(fields)} to the Velo maintainer's beta inbox. The report text (expected, actual, workaround), threadId, createdAt and conversation stayed local.`;
    }
    case "duplicate":
      return "Saved locally. A matching report was sent recently or is still being sent.";
    case "not_configured":
      return "Saved locally. Delivery is not configured in this build.";
    case "unavailable":
      return "Saved locally. Couldn't confirm delivery to the Velo maintainer's beta inbox.";
  }
};

/** The local report and delivery status for automatic feedback. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send or save it, and whether to include the conversation of the turns you set. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card. Never paste the conversation into it.";

/** What `t3_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in Velo under Settings > Labs, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `t3 feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

// One machine sends a problem (a subject and the failed call it follows) once in this long, so a
// day's reports of a problem count machines. Repeats are kept here and not sent.
export const REPEAT_REPORT_WINDOW_HOURS = 24;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask. Ask your agent in a thread to prepare a report, then review it on the card."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `t3 feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "t3 feedback cli";

/** Listed `t3` command paths a report may name. */
const T3_CLI_COMMANDS: ReadonlyArray<string> = [
  "velo",
  "velo help",
  "velo serve",
  "velo app",
  "velo pair",
  "velo auth",
  "velo auth connect-device",
  "velo auth connect-device approve",
  "velo auth connect-device list",
  "velo auth connect-device revoke",
  "velo auth pairing",
  "velo auth pairing create",
  "velo auth pairing list",
  "velo auth pairing revoke",
  "velo auth session",
  "velo auth session issue",
  "velo auth session list",
  "velo auth session revoke",
  "velo environment",
  "velo environment name",
  "velo environment link",
  "velo environment list",
  "velo environment unlink",
  "velo mcp",
  "velo mcp url",
  "velo browser",
  "velo browser open",
  "velo browser setup",
  "velo project",
  "velo project add",
  "velo project remove",
  "velo project rename",
  "velo thread",
  "velo thread list",
  "velo thread start",
  "velo thread send",
  "velo thread show",
  "velo thread configure",
  "velo feedback",
  "velo feedback list",
  "velo workflow",
  "velo workflow start",
  "velo workflow list",
  "velo workflow show",
  "velo workflow resume",
  "velo workflow cancel",
  "velo workflow signal",
  "velo workflow withdraw",
  "velo workflow questions",
  "velo workflow hooks",
  "velo workflow store",
  "velo workflow store list",
  "velo workflow store set",
  "velo workflow store delete",
  "velo up",
  "velo status",
  "velo service",
  "velo service install",
  "velo service restart",
  "velo service uninstall",
  "velo service status",
  "velo service protect",
  "velo update",
  "velo install",
  "velo uninstall",
  "velo theme",
  "velo theme set",
  "velo theme clear",
  "velo theme show",
  "velo trace",
  "velo trace summary",
  "velo doctor",
  "velo policy",
  "velo policy show",
  "velo policy check",
  "velo policy templates",
  "velo policy settings",
  "velo triage",
  "velo tunnel",
  "velo tunnel setup",
  "velo tunnel status",
  "velo tunnel remove",
  "velo profile",
  "velo profile login",
  "velo profile status",
  "velo profile remove",
  "velo profile join",
  "velo profile logout",
  "velo settings",
  "velo settings get",
  "velo settings schema",
  "velo settings set",
  "velo settings validate",
  "velo settings changes",
  "velo settings revert",
  "velo docs",
  "velo connect",
  "velo connect link",
  "velo connect login",
  "velo connect logout",
  "velo connect publish",
  "velo connect request",
  "velo connect request status",
  "velo connect request cancel",
  "velo connect status",
  "velo connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `t3-code-direct` for T3 tools it keeps out of Code Mode.
const T3_PREFIX = /^(?:mcp[-_]{1,2})?t3[-_]?code(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered T3 tool however a provider prefixed it, else undefined. */
export const resolveT3ToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolveT3McpToolId(name) ?? name.replace(T3_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `t3-code-<thread>_`, underscores and all: the longest name wins.
  if (!/^t3-code-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a T3 tool, a `t3` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (T3_CLI_COMMANDS.includes(subject)) return subject;
  return resolveT3ToolName(subject, toolNames) ?? "general";
};
