// @effect-diagnostics-next-line nodeBuiltinImport:off -- Temporary fixture setup for scratch archive tests.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path joins for scratch archive tests.
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import { packScratchFolder, unpackScratchFolder } from "./HandoffScratch.ts";

it.effect("checks bundle ownership before looking up the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");

    const failure = yield* handoffs
      .applyBundle({
        projectId: ProjectId.make("project-1"),
        repoRoot: "/unused",
        handoffId: "handoff",
        uploadOwner: "client:other",
        fenced: false,
        bundle: { attachmentId, branch: null, tip: "", snapshot: "" },
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: "Only the caller that prepared a pending upload can import it.",
    });
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
        Layer.provide(Layer.mock(HandoffGit.HandoffGit)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect(
  "packs and unpacks scratch files while skipping symlinks/.git and rejecting traversal",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-scratch-" });
        const src = NodePath.join(root, "src");
        const dst = NodePath.join(root, "dst");
        const archive = NodePath.join(root, "scratch.gz");
        NodeFS.mkdirSync(NodePath.join(src, ".git"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(src, "node_modules", "pkg"), { recursive: true });
        NodeFS.mkdirSync(dst, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(src, "note.md"), "hello\n");
        NodeFS.writeFileSync(NodePath.join(src, ".git", "HEAD"), "ref: refs/heads/main\n");
        NodeFS.writeFileSync(
          NodePath.join(src, "node_modules", "pkg", "index.js"),
          "module.exports=1\n",
        );
        NodeFS.symlinkSync(NodePath.join(src, "note.md"), NodePath.join(src, "link.md"));

        const packed = packScratchFolder(src, archive);
        expect(packed.fileCount).toBe(1);
        expect(packed.skipped.gitRepo).toBe(true);
        expect(packed.skipped.nodeModules).toBe(true);
        expect(packed.skipped.symlinks).toBe(true);

        expect(unpackScratchFolder(archive, dst)).toBe(1);
        expect(NodeFS.readFileSync(NodePath.join(dst, "note.md"), "utf8")).toBe("hello\n");
        expect(NodeFS.existsSync(NodePath.join(dst, "link.md"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(dst, ".git"))).toBe(false);

        // Crafted path-traversal archive must be rejected before writing outside dst.
        const evilPath = NodePath.join(root, "evil.gz");
        const header = Buffer.alloc(12);
        Buffer.from("MTSCR1\0\0", "ascii").copy(header, 0);
        header.writeUInt32BE(1, 8);
        const pathBuf = Buffer.from("../escaped.txt", "utf8");
        const contentBuf = Buffer.from("nope", "utf8");
        const entryHeader = Buffer.alloc(9);
        entryHeader.writeUInt32BE(pathBuf.byteLength, 0);
        entryHeader.writeUInt8(0, 4);
        entryHeader.writeUInt32BE(contentBuf.byteLength, 5);
        NodeFS.writeFileSync(
          evilPath,
          NodeZlib.gzipSync(Buffer.concat([header, entryHeader, pathBuf, contentBuf])),
        );
        expect(() => unpackScratchFolder(evilPath, dst)).toThrow(/disallowed path segment/);
        expect(NodeFS.existsSync(NodePath.join(root, "escaped.txt"))).toBe(false);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
