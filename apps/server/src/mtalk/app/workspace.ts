import {
  MTALK_APP_PROJECT_ID,
  MTALK_APP_PROJECT_TITLE,
  MtalkConfigSchemas,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { encodeJson } from "./json.ts";
import { appDocs } from "./docs.ts";

const RETIRED_DOCS = ["user-remote-access.md", "fleet-jobs.md", "bigquery-history.md"] as const;

export function configSchemas() {
  return Object.fromEntries(
    Object.entries(MtalkConfigSchemas).map(([scope, schema]) => {
      const document = Schema.toJsonSchemaDocument(Schema.toCodecJson(schema));
      return [scope, { ...document.schema, $defs: document.definitions }];
    }),
  );
}
export function appWorkspaceRoot(stateDir: string, path: Path.Path) {
  return path.basename(stateDir) === "userdata"
    ? path.join(path.dirname(stateDir), "app")
    : path.join(stateDir, "app");
}
export const generateWorkspace = Effect.fn("MtalkConfigService.generateWorkspace")(
  function* (input: {
    readonly stateDir: string;
    readonly machineId: string;
    readonly label: string;
    readonly version: string;
    readonly fleet: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Keep isolated dev state isolated, even when its home is shared with the installed app.
    const workspaceRoot = appWorkspaceRoot(input.stateDir, path);
    const docsDir = path.join(workspaceRoot, "docs");
    yield* fs.makeDirectory(docsDir, { recursive: true });
    yield* fs.makeDirectory(path.join(workspaceRoot, "schemas"), { recursive: true });
    yield* fs.writeFileString(
      path.join(workspaceRoot, "AGENTS.md"),
      `# ${MTALK_APP_PROJECT_TITLE}\n\nMachine: ${yield* encodeJson(input.label)} (${yield* encodeJson(input.machineId)})\nRunning version: ${yield* encodeJson(input.version)}\nFleet overview: ${input.fleet}\n\nUse mtalk_config_read/schema/update/changes and mtalk_docs_search first. Use mtalk settings and mtalk docs second. NEVER hand-edit settings.json or any database. Never change generated AGENTS.md, docs/ or schemas/. NOTES.md is yours and is preserved.\n\nTier 1 reversible preferences apply immediately and have Undo. Tier 2 code, unattended tokens, config repo, Labs, provider launch commands, MCP servers and project scripts require the owner's explicit approval of the exact diff. Never confirm on the owner's behalf. Tier 3 lock-out/destructive actions are forbidden: direct the owner to the manual Settings or project control. Supervised and plan mode cannot write; linked callers cannot change this machine. Never accept pasted secrets: use request_secret.\n`,
    );
    const activeDocs = new Set(Object.keys(appDocs));
    for (const retired of RETIRED_DOCS) {
      if (!activeDocs.has(retired)) {
        yield* fs.remove(path.join(docsDir, retired), { force: true }).pipe(Effect.ignore);
      }
    }
    for (const [name, text] of Object.entries(appDocs))
      yield* fs.writeFileString(path.join(docsDir, name), text);
    for (const [name, schema] of Object.entries(configSchemas()))
      yield* fs.writeFileString(
        path.join(workspaceRoot, "schemas", `${name}.json`),
        `${yield* encodeJson(schema)}\n`,
      );
    const notes = path.join(workspaceRoot, "NOTES.md");
    if (!(yield* fs.exists(notes)))
      yield* fs.writeFileString(notes, "# Notes\n\nOwner preferences and useful context.\n", {
        flag: "wx",
      });
    return { projectId: MTALK_APP_PROJECT_ID, title: MTALK_APP_PROJECT_TITLE, workspaceRoot };
  },
);
