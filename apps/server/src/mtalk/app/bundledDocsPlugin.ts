// @effect-diagnostics nodeBuiltinImport:off -- Vite build hook runs outside the server Effect runtime.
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
        "docs/user/project-settings.md",
        "docs/user/secrets.md",
        "docs/user/remote-access.md",
        "README.md",
      ];
      const docs = Object.fromEntries(
        files.map((file) => [
          file === "README.md" ? "fork.md" : `user-${NodePath.basename(file)}`,
          NodeFS.readFileSync(NodePath.join(root, file), "utf8"),
        ]),
      );
      return { code: JSON.stringify(docs), moduleType: "json" as const };
    },
  };
}
