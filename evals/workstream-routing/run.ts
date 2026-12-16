// Eval runner reads its output directory and calls the configured local model proxy.
// oxlint-disable effecttsgo/node-builtin-import -- This boundary intentionally uses native Node APIs outside the Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Schema from "effect/Schema";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  workstreamRoutePrompt,
  routeCandidates,
} from "../../apps/server/src/mtalk/workstreams/prompts.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { cases } from "./cases.ts";
import { organizerCases, gradeOrganizer } from "./organizer.ts";
import { grade } from "./grade.ts";
const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", default: "gpt-6-luna" },
    baseline: { type: "string" },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "2" },
  },
});
if (!values.out) throw new Error("Use --out <directory>.");
const proxy = proxyConfig();
const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    output: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          content: Schema.optionalKey(
            Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
          ),
        }),
      ),
    ),
    usage: Schema.optionalKey(Schema.Struct({ total_tokens: Schema.optionalKey(Schema.Number) })),
  }),
);
const rows: {
  id: string;
  source: string;
  model: string;
  sample: number;
  expected: string;
  text: string;
  pass: boolean;
  tokens: number;
}[] = [];
const allCases = [...cases, ...organizerCases];
for (const entry of allCases.filter((c) => !values.case || values.case.includes(c.id))) {
  const now = Date.parse("2026-12-08T12:00:00Z");
  const { members, candidates } = routeCandidates(
    {
      name: "Eval",
      goal: "Improve acme/app",
      members: ("candidates" in entry ? entry.candidates : []).map((candidate) => ({
        environmentId: EnvironmentId.make("local"),
        threadId: ThreadId.make(candidate.key),
        projectId: null,
        machine: "Local",
        reachable: true,
        title: candidate.title,
        state: candidate.state,
        lastUser: candidate.lastUser,
        lastAssistant: candidate.lastAssistant,
        updatedAt: DateTime.formatIso(
          DateTime.makeUnsafe(now - (candidate.minutesSinceActivity ?? 0) * 60_000),
        ),
        reply: candidate.replied,
        ...(candidate.branch !== undefined ? { branch: candidate.branch } : {}),
        ...(candidate.prs ? { prs: candidate.prs } : {}),
      })),
    },
    "local",
    now,
  );
  for (let sample = 0; sample < Number(values.samples); sample++) {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* HttpClientRequest.post(`${proxy.url}/responses`).pipe(
          HttpClientRequest.setHeaders(proxy.headers),
          HttpClientRequest.bodyJson({
            model: values.model,
            input:
              "prompt" in entry
                ? entry.prompt
                : workstreamRoutePrompt({
                    goal: "Improve acme/app",
                    text: entry.text,
                    candidates,
                  }),
            reasoning: { effort: "low" },
          }),
          Effect.flatMap(client.execute),
        );
        if (response.status !== 200)
          return yield* Effect.die(new Error(`Model API returned HTTP ${response.status}`));
        return decode(yield* response.json);
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.timeout("2 minutes")),
    );
    const text =
      result.output?.flatMap((o) => o.content?.flatMap((c) => c.text ?? []) ?? []).join("") ?? "";
    rows.push({
      id: entry.id,
      source: entry.source,
      model: values.model,
      sample,
      expected: entry.expected,
      text,
      pass:
        "prompt" in entry
          ? gradeOrganizer(text, entry.expected)
          : grade(
              text,
              entry.expected === "new" || entry.expected === "answer"
                ? entry.expected
                : String(
                    members.findIndex((candidate) => candidate.threadId === entry.expected) + 1,
                  ),
            ),
      tokens: result.usage?.total_tokens ?? 0,
    });
  }
}
await NodeFSP.mkdir(values.out, { recursive: true });
await NodeFSP.writeFile(NodePath.join(values.out, "results.json"), JSON.stringify(rows, null, 2));
const failed = allCases
  .filter((c) => {
    const samples = rows.filter((r) => r.id === c.id);
    return samples.length && samples.filter((r) => !r.pass).length >= samples.length / 2;
  })
  .map((c) => c.id);
const baseline = values.baseline
  ? (JSON.parse(await NodeFSP.readFile(NodePath.join(values.baseline, "results.json"), "utf8")) as {
      pass: boolean;
    }[])
  : null;
const summary = {
  model: values.model,
  samples: rows.length,
  passed: rows.filter((r) => r.pass).length,
  failedCases: failed,
  tokens: rows.reduce((sum, r) => sum + r.tokens, 0),
  cost: "Subscription proxy; no per-request price reported",
  baselinePassed: baseline?.filter((r) => r.pass).length ?? null,
};
await NodeFSP.writeFile(
  NodePath.join(values.out, "summary.json"),
  JSON.stringify(summary, null, 2),
);
process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
if (failed.length) process.exitCode = 1;
