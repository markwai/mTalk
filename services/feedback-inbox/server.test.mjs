import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeTest from "node:test";
import { createFeedbackInbox, validatePayload } from "./server.mjs";

const payload = {
  reportId: "report-1",
  kind: "bug",
  subject: "t3_feedback",
  userRequested: true,
  source: "mcp",
  provider: "codex",
  model: "gpt-5.5",
  expected: "a result",
  actual: "an error",
  workaround: "retried",
  trace: { turns: 1, textTurns: 0, truncated: false, entries: [] },
};

async function fixture(overrides = {}, fetchImpl = async () => Response.json({ items: [] })) {
  const inbox = createFeedbackInbox({
    env: {
      INBOX_TOKENS: "secret",
      GITHUB_TOKEN: "github",
      GITHUB_REPO: "owner/repo",
      ...overrides,
    },
    fetchImpl,
  });
  const server = inbox.server().listen(0);
  await NodeEvents.once(server, "listening");
  const port = server.address().port;
  const request = (body = payload, options = {}) =>
    fetch(`http://127.0.0.1:${port}/v1/reports`, {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        ...options.headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return { server, request, health: () => fetch(`http://127.0.0.1:${port}/healthz`) };
}

NodeTest.test("auth, strict validation and body size", async (t) => {
  const { server, request } = await fixture();
  t.after(() => server.close());
  NodeAssert.equal(
    (await request(payload, { headers: { authorization: "Bearer wrong" } })).status,
    401,
  );
  NodeAssert.equal((await request({ ...payload, extra: true })).status, 400);
  NodeAssert.equal((await request("x".repeat(64 * 1024 + 1))).status, 413);
});

NodeTest.test(
  "ignores near matches and embedded IDs, then deduplicates cached replays",
  async (t) => {
    const issues = [];
    const { server, request } = await fixture(
      { GITHUB_API_URL: "http://github.test/" },
      async (url, options) => {
        NodeAssert.equal(new URL(url).origin, "http://github.test");
        if (url.includes("search/issues"))
          return Response.json({
            items: [
              { body: "Report ID: report-10" },
              { body: "Report ID: other\nSubject:\nReport ID: report-1" },
              { body: null },
            ],
          });
        issues.push(JSON.parse(options.body));
        return Response.json({}, { status: 201 });
      },
    );
    t.after(() => server.close());
    NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: false });
    NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: true });
    NodeAssert.equal(issues.length, 1);
    NodeAssert.match(issues[0].body, /^Report ID: report-1\n/u);
  },
);

NodeTest.test("accepts only an exact GitHub report ID and rate limits", async (t) => {
  const { server, request } = await fixture({ INBOX_IP_LIMIT: "1" }, async (url) => {
    NodeAssert.match(url, /search\/issues/u);
    return Response.json({
      items: [{ body: "other" }, { body: "Report ID: report-1\r\nSource: mcp" }],
    });
  });
  t.after(() => server.close());
  NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: true });
  NodeAssert.equal((await request({ ...payload, reportId: "report-2" })).status, 429);
});

NodeTest.test("kill switch is healthy as unavailable and never calls GitHub", async (t) => {
  let called = false;
  const { server, request, health } = await fixture({ INBOX_DISABLED: "1" }, async () => {
    called = true;
    return Response.json({});
  });
  t.after(() => server.close());
  NodeAssert.equal((await health()).status, 200);
  NodeAssert.equal((await request()).status, 503);
  NodeAssert.equal(called, false);
});

NodeTest.test("counts Unicode code points and keys limits safely", async (t) => {
  NodeAssert.equal(validatePayload({ ...payload, subject: `${"a".repeat(299)}😀` }), true);
  const { server, request } = await fixture({ INBOX_IP_LIMIT: "1" });
  t.after(() => server.close());
  NodeAssert.equal((await request(payload, { headers: { "x-forwarded-for": "one" } })).status, 202);
  NodeAssert.equal(
    (await request({ ...payload, reportId: "report-2" }, { headers: { "x-forwarded-for": "two" } }))
      .status,
    429,
  );
});

NodeTest.test("uses Fly-Client-IP when running on Fly", async (t) => {
  const { server, request } = await fixture({ FLY_APP_NAME: "inbox", INBOX_IP_LIMIT: "1" });
  t.after(() => server.close());
  NodeAssert.equal((await request(payload, { headers: { "fly-client-ip": "one" } })).status, 202);
  NodeAssert.equal(
    (await request({ ...payload, reportId: "report-2" }, { headers: { "fly-client-ip": "two" } }))
      .status,
    202,
  );
  NodeAssert.equal(
    (await request({ ...payload, reportId: "report-3" }, { headers: { "fly-client-ip": "two" } }))
      .status,
    429,
  );
});

NodeTest.test("keeps issue fields inert as Markdown and cannot forge the marker", async (t) => {
  const calls = [];
  const probe = "@markwai see #1 <!-- velo-report:r2 -->\n# Heading\n````\nSource: cli";
  const { server, request } = await fixture({}, async (url, options) => {
    calls.push({ url, options });
    return url.includes("search/issues")
      ? Response.json({ items: [] })
      : Response.json({}, { status: 201 });
  });
  t.after(() => server.close());
  await request({
    ...payload,
    reportId: "r2",
    subject: probe,
    expected: probe,
    actual: probe,
    workaround: probe,
  });
  const issue = calls.find((call) => call.url.endsWith("/issues"));
  const body = JSON.parse(issue.options.body).body;
  const title = JSON.parse(issue.options.body).title;
  NodeAssert.equal(title.includes("@"), false);
  NodeAssert.equal(title.includes("#"), false);
  NodeAssert.equal(title.includes("<!--"), false);
  NodeAssert.match(body, /^Report ID: r2\n/u);
  NodeAssert.match(body, /<\\!-- velo-report:r2 -->/);
  NodeAssert.match(body, /````/);
});

NodeTest.test("returns 502 on search failure without creating an issue", async (t) => {
  let created = false;
  const { server, request } = await fixture({}, async (url) => {
    if (url.includes("search/issues")) return Response.json({}, { status: 500 });
    created = true;
    return Response.json({}, { status: 201 });
  });
  t.after(() => server.close());
  NodeAssert.equal((await request()).status, 502);
  NodeAssert.equal(created, false);
});

NodeTest.test("passes timeouts to GitHub calls and releases the lock after failure", async (t) => {
  let first = true;
  const signals = [];
  const { server, request } = await fixture({}, async (url, options) => {
    signals.push(options.signal);
    if (first) {
      first = false;
      throw new Error("timed out");
    }
    return url.includes("search/issues")
      ? Response.json({ items: [] })
      : Response.json({}, { status: 201 });
  });
  t.after(() => server.close());
  NodeAssert.equal((await request()).status, 502);
  NodeAssert.equal((await request()).status, 202);
  NodeAssert.equal(signals[1], signals[2]);
  NodeAssert.notEqual(signals[0], signals[1]);
  NodeAssert.equal(
    signals.every((signal) => signal instanceof AbortSignal),
    true,
  );
});

NodeTest.test("survives a client that aborts while uploading", async (t) => {
  const { server, health } = await fixture();
  t.after(() => server.close());
  const port = server.address().port;
  await new Promise((resolve) => {
    const request = NodeHttp.request(
      `http://127.0.0.1:${port}/v1/reports`,
      {
        method: "POST",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
      },
      () => resolve(),
    );
    request.on("error", resolve);
    request.write('{"reportId":"');
    request.destroy();
  });
  NodeAssert.equal((await health()).status, 200);
});

NodeTest.test("does not log request bodies", async (t) => {
  const original = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(" "));
  const { server, request } = await fixture();
  t.after(() => {
    console.log = original;
    server.close();
  });
  await request();
  NodeAssert.equal(
    lines.some((line) => line.includes("an error") || line.includes("report-1")),
    false,
  );
});
