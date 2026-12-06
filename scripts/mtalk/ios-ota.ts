// @effect-diagnostics globalDate:off -- A one-shot install script outside an Effect runtime.
// @effect-diagnostics nodeBuiltinImport:off -- Runs from update:ios before any Effect runtime exists.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

export interface OtaApp {
  readonly bundleId: string;
  readonly version: string;
  readonly title: string;
  readonly commit: string | null;
}

const escapeXml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

export function otaManifest(app: OtaApp, ipaUrl: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array>
        <dict>
          <key>kind</key><string>software-package</string>
          <key>url</key><string>${escapeXml(ipaUrl)}</string>
        </dict>
      </array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key><string>${escapeXml(app.bundleId)}</string>
        <key>bundle-version</key><string>${escapeXml(app.version)}</string>
        <key>kind</key><string>software</string>
        <key>title</key><string>${escapeXml(app.title)}</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>
`;
}

export function otaPage(app: OtaApp, manifestUrl: string) {
  const install = `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`;
  const build = app.commit ? ` · ${escapeXml(app.commit.slice(0, 10))}` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Install ${escapeXml(app.title)}</title>
<style>
  body { font: 17px -apple-system, system-ui, sans-serif; margin: 0; padding: 48px 24px; text-align: center; color: #111; background: #fff; }
  @media (prefers-color-scheme: dark) { body { color: #eee; background: #000; } }
  a { display: inline-block; margin: 24px 0; padding: 14px 32px; border-radius: 14px; background: #0a84ff; color: #fff; text-decoration: none; font-weight: 600; }
  p { color: #888; font-size: 15px; }
</style>
</head>
<body>
<h1>${escapeXml(app.title)}</h1>
<p>${escapeXml(app.version)}${build}</p>
<a href="${escapeXml(install)}">Install</a>
<p>Open this page in Safari. After you tap Install and confirm, mTalk updates in place and keeps its data.</p>
</body>
</html>
`;
}

export function otaRequestHandler(options: {
  readonly token: string;
  readonly ipaPath: string;
  readonly page: () => string;
  readonly manifest: () => string;
  readonly onDownloaded: () => void;
}): NodeHttp.RequestListener {
  const ipaSize = NodeFS.statSync(options.ipaPath).size;
  const root = `/${options.token}/`;
  return (request, response) => {
    const path = (request.url ?? "/").split("?")[0];
    const headOnly = request.method === "HEAD";
    if (request.method !== "GET" && !headOnly) {
      response.writeHead(405).end();
      return;
    }
    const send = (type: string, body: string) => {
      response.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      response.end(headOnly ? undefined : body);
    };
    if (path === root) return send("text/html; charset=utf-8", options.page());
    if (path === `${root}manifest.plist`) return send("text/xml", options.manifest());
    if (path !== `${root}app.ipa`) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": ipaSize,
      "cache-control": "no-store",
    });
    if (headOnly) {
      response.end();
      return;
    }
    NodeStream.pipeline(NodeFS.createReadStream(options.ipaPath), response, (error) => {
      if (!error) options.onDownloaded();
    });
  };
}

export function quickTunnelUrl(output: string) {
  return output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0] ?? null;
}

function readApp(appPath: string, commit: string | null): OtaApp {
  const info = JSON.parse(
    NodeChildProcess.execFileSync(
      "plutil",
      ["-convert", "json", "-o", "-", NodePath.join(appPath, "Info.plist")],
      { encoding: "utf8" },
    ),
  ) as Record<string, string | undefined>;
  return {
    bundleId: info.CFBundleIdentifier ?? "",
    version: info.CFBundleShortVersionString ?? "0",
    title: info.CFBundleDisplayName ?? info.CFBundleName ?? "mTalk",
    commit,
  };
}

function provisionedDeviceCount(appPath: string) {
  const profile = NodePath.join(appPath, "embedded.mobileprovision");
  if (!NodeFS.existsSync(profile)) return null;
  const plist = NodeChildProcess.execFileSync("security", ["cms", "-D", "-i", profile], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const devices = plist.match(/<key>ProvisionedDevices<\/key>\s*<array>([\s\S]*?)<\/array>/);
  return devices ? (devices[1]!.match(/<string>/g) ?? []).length : 0;
}

async function waitUntilReachable(url: string, deadline: number) {
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { method: "HEAD" });
      if (response.ok) return true;
    } catch {
      // The quick tunnel's hostname takes a few seconds to resolve.
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  return false;
}

async function main(appPath: string) {
  const timeoutMinutes = Number(process.env.MTALK_OTA_TIMEOUT_MINUTES ?? "30");
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
    throw new Error("MTALK_OTA_TIMEOUT_MINUTES must be a positive number of minutes.");
  }
  const app = readApp(appPath, process.env.MTALK_MOBILE_COMMIT?.trim() || null);
  const devices = provisionedDeviceCount(appPath);
  if (devices === null || devices === 0) {
    throw new Error(
      "The build is not signed with a development profile that lists devices, so iOS will refuse an over-the-air install.",
    );
  }

  const stage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-ota-"));
  let server: NodeHttp.Server | null = null;
  let tunnel: NodeChildProcess.ChildProcess | null = null;
  let finishing = false;
  const finish = async (code: number) => {
    if (finishing) return;
    finishing = true;
    server?.close();
    if (tunnel && tunnel.exitCode === null && tunnel.signalCode === null) {
      const exited = new Promise((resolve) => tunnel!.once("exit", resolve));
      tunnel.kill("SIGTERM");
      const forced = setTimeout(() => tunnel!.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(forced);
    }
    NodeFS.rmSync(stage, { recursive: true, force: true });
    process.exit(code);
  };
  const fail = (message: string) => {
    console.error(message);
    void finish(1);
  };
  process.on("SIGINT", () => void finish(130));
  process.on("SIGTERM", () => void finish(143));
  process.on("uncaughtException", (error) => fail(error.message));
  process.on("unhandledRejection", (error) =>
    fail(error instanceof Error ? error.message : String(error)),
  );

  try {
    NodeFS.mkdirSync(NodePath.join(stage, "Payload"));
    NodeChildProcess.execFileSync("ditto", [
      appPath,
      NodePath.join(stage, "Payload", NodePath.basename(appPath)),
    ]);
    NodeChildProcess.execFileSync("zip", ["-qry", "app.ipa", "Payload"], { cwd: stage });
    NodeFS.rmSync(NodePath.join(stage, "Payload"), { recursive: true, force: true });
  } catch (error) {
    return fail(`Could not package the app: ${error instanceof Error ? error.message : error}`);
  }

  const token = NodeCrypto.randomBytes(16).toString("hex");
  let base = "";
  let expiry: ReturnType<typeof setTimeout> | null = null;
  let downloaded = false;
  server = NodeHttp.createServer(
    otaRequestHandler({
      token,
      ipaPath: NodePath.join(stage, "app.ipa"),
      page: () => otaPage(app, `${base}/manifest.plist`),
      manifest: () => otaManifest(app, `${base}/app.ipa`),
      onDownloaded: () => {
        if (downloaded) return;
        downloaded = true;
        if (expiry) clearTimeout(expiry);
        console.log(
          "==> The phone downloaded the app; iOS installs it now. Closing the link in 2 minutes.",
        );
        setTimeout(() => void finish(0), 120_000);
      },
    }),
  );
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  const config = NodePath.join(stage, "cloudflared.yml");
  NodeFS.writeFileSync(config, "{}\n");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("TUNNEL_")),
  );
  tunnel = NodeChildProcess.spawn(
    "cloudflared",
    ["tunnel", "--no-autoupdate", "--config", config, "--url", `http://127.0.0.1:${port}`],
    { stdio: ["ignore", "pipe", "pipe"], env },
  );
  tunnel.on("error", (error) => fail(`Could not start cloudflared: ${error.message}`));
  tunnel.on("exit", (code) => {
    if (!finishing) fail(`cloudflared exited (${code}); the install link no longer works.`);
  });
  const host = await new Promise<string | null>((resolve) => {
    let output = "";
    const timer = setTimeout(() => resolve(null), 60_000);
    const read = (chunk: Buffer) => {
      if (output.length > 64_000) return;
      output += chunk.toString();
      const url = quickTunnelUrl(output);
      if (url) {
        clearTimeout(timer);
        resolve(url);
      }
    };
    tunnel!.stdout!.on("data", read);
    tunnel!.stderr!.on("data", read);
  });
  if (!host) return fail("cloudflared did not hand out a quick tunnel link within a minute.");
  base = `${host}/${token}`;
  if (!(await waitUntilReachable(`${base}/manifest.plist`, Date.now() + 120_000))) {
    return fail(`The link ${base}/ did not become reachable within two minutes.`);
  }

  console.log(`==> Signed for ${devices} registered devices; the phone must be one of them.`);
  console.log("==> Open this link on the iPhone in Safari, then tap Install:");
  console.log(`    ${base}/`);
  console.log(
    `==> The link works for ${timeoutMinutes} minutes or until 2 minutes after the phone downloads the app.`,
  );
  expiry = setTimeout(
    () => fail("==> No download before the link expired; run update:ios --ota again."),
    timeoutMinutes * 60_000,
  );
}

if (process.argv[1] && import.meta.filename === NodePath.resolve(process.argv[1])) {
  const appPath = process.argv[2];
  if (!appPath) {
    console.error("Usage: node scripts/mtalk/ios-ota.ts <path to signed .app>");
    process.exit(1);
  }
  main(appPath).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
