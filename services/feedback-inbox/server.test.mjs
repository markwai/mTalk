import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeTest from "node:test";
import { createFeedbackInbox } from "./server.mjs";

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

NodeTest.test("files once and uses the hidden marker for a restart-safe duplicate", async (t) => {
  const calls = [];
  const { server, request } = await fixture({}, async (url, options) => {
    calls.push({ url, options });
    if (url.includes("search/issues")) return Response.json({ items: [] });
    return Response.json({ html_url: "https://github.test/issues/1" }, { status: 201 });
  });
  t.after(() => server.close());
  NodeAssert.equal((await request()).status, 202);
  NodeAssert.equal((await request()).status, 200);
  NodeAssert.equal(calls.filter((call) => call.url.endsWith("/issues")).length, 1);
  NodeAssert.match(
    calls.find((call) => call.url.endsWith("/issues")).options.body,
    /velo-report:report-1/,
  );
});

NodeTest.test("accepts a duplicate found in GitHub and rate limits", async (t) => {
  const { server, request } = await fixture({ INBOX_IP_LIMIT: "1" }, async (url) =>
    url.includes("search/issues")
      ? Response.json({ items: [{ number: 1 }] })
      : Response.json({}, { status: 201 }),
  );
  t.after(() => server.close());
  NodeAssert.equal((await request()).status, 202);
  NodeAssert.equal((await request({ ...payload, reportId: "report-2" })).status, 429);
});

NodeTest.test("kill switch is healthy as unavailable and never calls GitHub", async (t) => {
  let called = false;
  const { server, request, health } = await fixture({ INBOX_DISABLED: "1" }, async () => {
    called = true;
    return Response.json({});
  });
  t.after(() => server.close());
  NodeAssert.equal((await health()).status, 503);
  NodeAssert.equal((await request()).status, 503);
  NodeAssert.equal(called, false);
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
