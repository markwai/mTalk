// oxlint-disable effecttsgo/node-builtin-import -- Vite build hook runs outside the server Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Bundle current guide sources into installed servers, which do not carry a source checkout.
export function bundledDocsPlugin() {
  return {
    name: "mtalk:app-docs",
    load(id: string) {
      if (!id.replaceAll("\\", "/").endsWith("/mtalk/app/bundledDocs.json")) return;
      const root = NodePath.resolve(import.meta.dirname, "../../../../..");
      const files = [
        "docs/user/keybindings.md",
        "docs/user/workstreams.md",
        "docs/user/project-settings.md",
        "docs/user/secrets.md",
        "README.md",
      ];
      const normalize = (content: string) =>
        content
          .replace(/\n### Webhook automations[\s\S]*$/m, "\n")
          .replace(/\bT3[ ]Code\b/g, "mTalk")
          .replaceAll("~/.t3", "~/.mtalk");
      const docs = Object.fromEntries(
        files.map((file) => {
          const raw = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
          return [
            file === "README.md" ? "fork.md" : `user-${NodePath.basename(file)}`,
            file === "README.md" ? raw : normalize(raw),
          ];
        }),
      );
      return { code: JSON.stringify(docs), moduleType: "json" as const };
    },
  };
}
