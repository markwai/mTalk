// @effect-diagnostics nodeBuiltinImport:off -- Serves the real request handler on a local port.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { otaManifest, otaPage, otaRequestHandler, quickTunnelUrl } from "./ios-ota.ts";

const app = {
  bundleId: "com.markwai.mtalk",
  version: "0.0.1",
  title: "mTalk & co",
  commit: "0123456789abcdef",
};

it("points the manifest at the package and escapes its fields", () => {
  const manifest = otaManifest(app, "https://example.trycloudflare.com/t/app.ipa");
  expect(manifest).toContain("<string>https://example.trycloudflare.com/t/app.ipa</string>");
  expect(manifest).toContain("<key>bundle-identifier</key><string>com.markwai.mtalk</string>");
  expect(manifest).toContain("<string>mTalk &amp; co</string>");
});

it("links the install button to the encoded manifest URL", () => {
  const page = otaPage(app, "https://example.trycloudflare.com/t/manifest.plist");
  expect(page).toContain(
    'href="itms-services://?action=download-manifest&amp;url=https%3A%2F%2Fexample.trycloudflare.com%2Ft%2Fmanifest.plist"',
  );
  expect(page).toContain("0.0.1 · 0123456789");
});

it("finds the quick tunnel link in cloudflared output", () => {
  expect(
    quickTunnelUrl(
      "INF |  https://hall-commissioner-skiing-martial.trycloudflare.com  |\nINF Registered",
    ),
  ).toBe("https://hall-commissioner-skiing-martial.trycloudflare.com");
  expect(quickTunnelUrl("INF Requesting new quick Tunnel on trycloudflare.com...")).toBeNull();
});

it("serves only the token's files and reports one finished download, never on HEAD", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ios-ota-test-"));
  const ipaPath = NodePath.join(directory, "app.ipa");
  NodeFS.writeFileSync(ipaPath, "x".repeat(4096));
  let downloads = 0;
  let reportDownload = () => {};
  const downloaded = new Promise<void>((resolve) => {
    reportDownload = resolve;
  });
  const server = NodeHttp.createServer(
    otaRequestHandler({
      token: "t0ken",
      ipaPath,
      page: () => "page",
      manifest: () => "manifest",
      onDownloaded: () => {
        downloads++;
        reportDownload();
      },
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const rawStatus = (path: string) =>
    new Promise<number>((resolve, reject) => {
      NodeHttp.get({ host: "127.0.0.1", port, path }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      }).on("error", reject);
    });
  try {
    expect(await (await fetch(`${base}/t0ken/`)).text()).toBe("page");
    expect(await (await fetch(`${base}/t0ken/manifest.plist?x=1`)).text()).toBe("manifest");
    const head = await fetch(`${base}/t0ken/app.ipa`, { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe("4096");
    expect(downloads).toBe(0);
    const body = await (await fetch(`${base}/t0ken/app.ipa`)).arrayBuffer();
    expect(body.byteLength).toBe(4096);
    await downloaded;
    expect(downloads).toBe(1);
    expect((await fetch(`${base}/wrong/app.ipa`)).status).toBe(404);
    expect(await rawStatus("//%zz")).toBe(404);
    expect(await rawStatus("/t0ken/../t0ken/app.ipa")).toBe(404);
  } finally {
    server.close();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
