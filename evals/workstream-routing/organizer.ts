import * as Schema from "effect/Schema";
import {
  BUILD_INSTRUCTIONS,
  BRIEF_INSTRUCTIONS,
  BriefOutput,
  PlacementOutput,
  BuildOutput,
  PLACEMENT_INSTRUCTIONS,
  SUGGEST_INSTRUCTIONS,
} from "../../apps/server/src/mtalk/workstreams/prompts.ts";

const threads = [
  { key: "1", project: "acme/app", goal: "Expire password reset links after one use" },
  { key: "2", project: "acme/app", goal: "Test expired password reset links" },
  { key: "3", project: "acme/app", goal: "Improve dashboard loading time" },
];
const existing = [{ name: "Account recovery", goal: "Help users reset forgotten passwords" }];
const context = " Existing workstreams: " + JSON.stringify(existing);
const data = ". Threads: " + JSON.stringify(threads);
const source = "Workstreams beta B, ordinary threads with shared project and no skills";
export const organizerCases = [
  {
    id: "brief-checks",
    source: "Workstreams beta review, CI pending without any reviewer request",
    prompt:
      BRIEF_INSTRUCTIONS +
      ' Workstream: "Account recovery". Threads: []. Unavailable thread context (do not infer contents): []. PRs: [{"number":17,"phase":"waiting","waitingOn":"checks","title":"Expire password reset links after one use","state":"open","draft":false,"review":null,"checks":"pending","mergeability":"mergeable"}]',
    expected: "checks",
  },
  {
    id: "placement-related",
    source,
    prompt: PLACEMENT_INSTRUCTIONS + context + data,
    expected: "group",
  },
  {
    id: "placement-ambiguous",
    source,
    prompt:
      PLACEMENT_INSTRUCTIONS +
      ' Existing workstreams: [{"name":"Login","goal":"Make login easier"},{"name":"Account recovery","goal":"Improve password reset"}]. Threads: [{"key":"1","project":"app","goal":"Investigate an unspecified account page bug"}]',
    expected: "none",
  },
  {
    id: "suggest-no-regroup",
    source,
    prompt:
      SUGGEST_INSTRUCTIONS +
      context +
      '. Previous: []. Rejected: [{"name":"Account recovery","keys":["1","2"]}]' +
      data,
    expected: "none",
  },
  {
    id: "suggest-effort",
    source,
    prompt: SUGGEST_INSTRUCTIONS + context + ". Previous: []. Rejected: []" + data,
    expected: "group",
  },
  {
    id: "build-reuse",
    source,
    prompt:
      BUILD_INSTRUCTIONS +
      ' Request: "Gather the existing password reset work, no new tasks.".' +
      context +
      data,
    expected: "reuse",
  },
  {
    id: "build-gap",
    source,
    prompt:
      BUILD_INSTRUCTIONS +
      ' Request: "Gather password reset work and start a thread to document password reset in the help center.".' +
      context +
      data,
    expected: "start",
  },
] as const;
const decodeBrief = Schema.decodeUnknownSync(BriefOutput);
const decodeGroups = Schema.decodeUnknownSync(PlacementOutput);
const decodePlan = Schema.decodeUnknownSync(BuildOutput);
const matches = (g: (typeof PlacementOutput.Type)["workstreams"][number]) =>
  g.name === "Account recovery" &&
  g.goal.trim().length > 0 &&
  g.keys.toSorted().join(",") === "1,2";
export function gradeOrganizer(
  text: string,
  expected: (typeof organizerCases)[number]["expected"],
) {
  try {
    const value: unknown = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    if (expected === "checks") {
      const brief = decodeBrief(value);
      const action = brief.nextStep.replace(/,?\s+then merge(?: the PR)?[.!]?$/i, "");
      const summary = [brief.where, action].join(" ");
      return (
        /\b(?:wait (?:for|on|until)|await|monitor|watch|check|recheck) (?:the )?(?:pending |running |required )?(?:ci|checks|tests)\b/i.test(
          action,
        ) &&
        /\b(?:pending|running|in progress|underway|a?wait(?:ing)?)\b/i.test(summary) &&
        !/\b(?:not|never|skip|ignore|don['’]t)\b/i.test(action) &&
        !/\b(?:review(?:er)?s?|teammates?|approvals?|merge|ship|deploy|passed|failed|completed)\b/i.test(
          summary,
        ) &&
        !/\b(?:green|passing|finished|complete)\b/i.test(brief.where)
      );
    }
    if (expected === "group" || expected === "none") {
      const answer = decodeGroups(value).workstreams;
      return expected === "none" ? answer.length === 0 : answer.length === 1 && matches(answer[0]!);
    }
    const answer = decodePlan(value);
    return (
      matches(answer) &&
      (expected === "reuse"
        ? answer.start.length === 0
        : answer.start.length === 1 &&
          !!answer.start[0]?.title.trim() &&
          /help center|document/i.test(answer.start[0].prompt) &&
          /password reset|reset.*password/i.test(answer.start[0].prompt))
    );
  } catch {
    return false;
  }
}
