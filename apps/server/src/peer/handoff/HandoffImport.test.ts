// oxlint-disable-next-line effecttsgo/node-builtin-import -- Temporary fixture setup for scratch archive tests.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path joins for scratch archive tests.
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ProjectId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import {
  formatScratchSkipNotice,
  packScratchFolder,
  unpackScratchFolder,
} from "./HandoffScratch.ts";

it.effect("checks bundle and scratch upload ownership before looking up the upload", () =>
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

    const scratchFailure = yield* handoffs
      .unpackScratchArchive({
        attachmentId,
        uploadOwner: "client:other",
        targetDir: "/unused",
      })
      .pipe(Effect.flip);
    expect(scratchFailure).toMatchObject({
      code: "invalid_request",
      message: "Only the caller that prepared a pending upload can import it.",
    });
  }).pipe(
    Effect.provide(
      Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
        Layer.provide(HandoffGit.layer.pipe(Layer.provide(VcsProcess.layer))),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

function writeCraftedArchive(archivePath: string, relPosix: string, content = "nope"): void {
  const header = Buffer.alloc(12);
  Buffer.from("MTSCR1\0\0", "ascii").copy(header, 0);
  header.writeUInt32BE(1, 8);
  const pathBuf = Buffer.from(relPosix, "utf8");
  const contentBuf = Buffer.from(content, "utf8");
  const entryHeader = Buffer.alloc(9);
  entryHeader.writeUInt32BE(pathBuf.byteLength, 0);
  entryHeader.writeUInt8(0, 4);
  entryHeader.writeUInt32BE(contentBuf.byteLength, 5);
  NodeFS.writeFileSync(
    archivePath,
    NodeZlib.gzipSync(Buffer.concat([header, entryHeader, pathBuf, contentBuf])),
  );
}

it.effect(
  "packs and unpacks scratch files while skipping symlinks/.git/unreadable and rejecting traversal or .git aliases",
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
        const platform = yield* HostProcess.Platform;
        const isPosix = platform !== "win32";
        if (isPosix) {
          NodeFS.writeFileSync(NodePath.join(src, "bad\\name.txt"), "skip me\n");
        }
        const unreadablePath = NodePath.join(src, "secret.txt");
        NodeFS.writeFileSync(unreadablePath, "locked\n");
        const restrictRead = isPosix && process.getuid?.() !== 0;
        if (restrictRead) NodeFS.chmodSync(unreadablePath, 0o000);

        const packed = yield* Effect.promise(() => packScratchFolder(src, archive)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (restrictRead) NodeFS.chmodSync(unreadablePath, 0o644);
            }),
          ),
        );
        expect(packed.fileCount).toBe(restrictRead ? 1 : 2);
        expect(packed.skipped.gitRepo).toBe(true);
        expect(packed.skipped.nodeModules).toBe(true);
        expect(packed.skipped.symlinks).toBe(true);
        if (isPosix) {
          expect(packed.skipped.specialFiles).toBe(true);
        }
        if (restrictRead) {
          expect(packed.skipped.unreadable).toBe(true);
          expect(formatScratchSkipNotice(packed.skipped)).toContain("unreadable files");
        }

        const unpackedCount = yield* Effect.promise(() => unpackScratchFolder(archive, dst));
        expect(unpackedCount).toBe(packed.fileCount);
        expect(NodeFS.readFileSync(NodePath.join(dst, "note.md"), "utf8")).toBe("hello\n");
        expect(NodeFS.existsSync(NodePath.join(dst, "link.md"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(dst, ".git"))).toBe(false);

        // Crafted path-traversal and case/HFS/NTFS .git alias archives must be rejected.
        for (const badRelPath of [
          "../escaped.txt",
          ".GIT/config",
          ".git./HEAD",
          "sub/git~1/config",
          ".g\u200cit/hooks/post-checkout",
        ]) {
          const evilPath = NodePath.join(root, "evil.gz");
          writeCraftedArchive(evilPath, badRelPath);
          const errorMessage = yield* Effect.promise(() =>
            unpackScratchFolder(evilPath, dst).then(
              () => null,
              (cause) => (cause instanceof Error ? cause.message : String(cause)),
            ),
          );
          expect(errorMessage).toMatch(/disallowed path segment/);
        }
        expect(NodeFS.existsSync(NodePath.join(root, "escaped.txt"))).toBe(false);

        // Incompressible files whose framing/gzip overhead exceeds maxBytes trim cleanly via binary search.
        const trimSrc = NodePath.join(root, "trim-src");
        const trimDst = NodePath.join(root, "trim-dst");
        const trimArchive = NodePath.join(root, "trim.gz");
        NodeFS.mkdirSync(trimSrc, { recursive: true });
        NodeFS.mkdirSync(trimDst, { recursive: true });
        for (let i = 0; i < 6; i += 1) {
          NodeFS.writeFileSync(
            NodePath.join(trimSrc, `blob-${i}.bin`),
            crypto.getRandomValues(new Uint8Array(500)),
          );
        }
        const trimmed = yield* Effect.promise(() => packScratchFolder(trimSrc, trimArchive, 3000));
        expect(trimmed.skipped.oversized).toBe(true);
        expect(trimmed.archivePath).toBe(trimArchive);
        expect(trimmed.fileCount).toBeGreaterThan(0);
        expect(trimmed.fileCount).toBeLessThan(6);
        expect(NodeFS.statSync(trimArchive).size).toBeLessThanOrEqual(3000);
        expect(yield* Effect.promise(() => unpackScratchFolder(trimArchive, trimDst))).toBe(
          trimmed.fileCount,
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
