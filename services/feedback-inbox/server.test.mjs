import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { createFeedbackInbox, fileFeedbackIssue, validatePayload } from "./server.mjs";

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

const makeRateLimiters = ({ ipLimit = Infinity, globalLimit = Infinity } = {}) => {
  const ipCounts = new Map();
  let globalCount = 0;
  return {
    ip: {
      limit: async ({ key }) => {
        const count = (ipCounts.get(key) ?? 0) + 1;
        ipCounts.set(key, count);
        return { success: count <= ipLimit };
      },
    },
    global: {
      limit: async () => {
        globalCount += 1;
        return { success: globalCount <= globalLimit };
      },
    },
  };
};

const makeDedupeBinding = (env, fetchImpl) => {
  const records = new Map();
  const locks = new Map();
  const binding = {
    records,
    idFromName: (reportId) => reportId,
    get: (id) => ({
      fetch: async (_url, init) => {
        const previous = locks.get(id) ?? Promise.resolve();
        const operation = previous.then(async () => {
          if (records.has(id)) return Response.json({ duplicate: true, replay: true });
          try {
            const result = await fileFeedbackIssue(JSON.parse(init.body), { env, fetchImpl });
            records.set(id, result.issueUrl ?? null);
            return Response.json({ duplicate: result.duplicate, replay: false });
          } catch {
            return Response.json({ error: "sink_unavailable" }, { status: 502 });
          }
        });
        locks.set(
          id,
          operation.catch(() => {}),
        );
        return operation;
      },
    }),
  };
  return binding;
};

async function fixture(
  overrides = {},
  fetchImpl = async (url) => {
    if (url.includes("search/issues")) return Response.json({ items: [] });
    return Response.json({}, { status: 201 });
  },
  limits = {},
) {
  const env = {
    INBOX_TOKENS: "secret",
    GITHUB_TOKEN: "github",
    GITHUB_REPO: "owner/repo",
    ...overrides,
  };
  const handler = createFeedbackInbox({
    env,
    fetchImpl,
    rateLimiters: makeRateLimiters(limits),
    dedupeBinding: makeDedupeBinding(env, fetchImpl),
  });
  const request = (body = payload, options = {}) =>
    handler(
      new Request(`https://inbox.test${options.path ?? "/v1/reports"}`, {
        method: "POST",
        headers: {
          authorization: "Bearer secret",
          "content-type": "application/json",
          ...options.headers,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  const health = () => handler(new Request("https://inbox.test/healthz"));
  return { handler, request, health };
}

NodeTest.test("auth, strict validation and body size", async () => {
  const { request } = await fixture();
  NodeAssert.equal(
    (await request(payload, { headers: { authorization: "Bearer wrong" } })).status,
    401,
  );
  NodeAssert.equal((await request({ ...payload, extra: true })).status, 400);
  NodeAssert.equal((await request("x".repeat(64 * 1024 + 1))).status, 413);
});

NodeTest.test(
  "ignores near matches and embedded IDs, then deduplicates durable replays",
  async () => {
    const issues = [];
    const { request } = await fixture(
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
        return Response.json({ html_url: "https://github.test/issues/1" }, { status: 201 });
      },
    );
    NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: false });
    NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: true });
    NodeAssert.equal(issues.length, 1);
    NodeAssert.match(issues[0].body, /^Report ID: report-1\n/u);
  },
);

NodeTest.test("accepts only an exact GitHub report ID and rate limits", async () => {
  const { request } = await fixture(
    {},
    async (url) => {
      NodeAssert.match(url, /search\/issues/u);
      return Response.json({
        items: [{ body: "other" }, { body: "Report ID: report-1\r\nSource: mcp" }],
      });
    },
    { ipLimit: 1 },
  );
  NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: true });
  NodeAssert.equal((await request({ ...payload, reportId: "report-2" })).status, 429);
});

NodeTest.test("kill switch is healthy as unavailable and never calls GitHub", async () => {
  let called = false;
  const { request, health } = await fixture({ INBOX_DISABLED: "1" }, async () => {
    called = true;
    return Response.json({});
  });
  NodeAssert.equal((await health()).status, 200);
  NodeAssert.equal((await request()).status, 503);
  NodeAssert.equal(called, false);
});

NodeTest.test("counts Unicode code points and keys limits safely", async () => {
  NodeAssert.equal(validatePayload({ ...payload, subject: `${"a".repeat(299)}😀` }), true);
  const { request } = await fixture({}, undefined, { ipLimit: 1 });
  NodeAssert.equal(
    (await request(payload, { headers: { "CF-Connecting-IP": "one" } })).status,
    202,
  );
  NodeAssert.equal(
    (
      await request(
        { ...payload, reportId: "report-2" },
        { headers: { "CF-Connecting-IP": "two" } },
      )
    ).status,
    202,
  );
  NodeAssert.equal(
    (
      await request(
        { ...payload, reportId: "report-3" },
        { headers: { "CF-Connecting-IP": "two" } },
      )
    ).status,
    429,
  );
});

NodeTest.test("uses CF-Connecting-IP for per-IP limits", async () => {
  const { request } = await fixture({}, undefined, { ipLimit: 1 });
  NodeAssert.equal(
    (await request(payload, { headers: { "CF-Connecting-IP": "one" } })).status,
    202,
  );
  NodeAssert.equal(
    (
      await request(
        { ...payload, reportId: "report-2" },
        { headers: { "CF-Connecting-IP": "two" } },
      )
    ).status,
    202,
  );
  NodeAssert.equal(
    (
      await request(
        { ...payload, reportId: "report-3" },
        { headers: { "CF-Connecting-IP": "two" } },
      )
    ).status,
    429,
  );
});

NodeTest.test("enforces the global rate limit across IPs", async () => {
  const { request } = await fixture({}, undefined, { globalLimit: 1 });
  NodeAssert.equal(
    (await request(payload, { headers: { "CF-Connecting-IP": "one" } })).status,
    202,
  );
  NodeAssert.equal(
    (
      await request(
        { ...payload, reportId: "report-2" },
        { headers: { "CF-Connecting-IP": "two" } },
      )
    ).status,
    429,
  );
});

NodeTest.test("coalesces concurrent requests and keeps one issue after a retry", async () => {
  let releaseSearch;
  let searchStarted;
  const started = new Promise((resolve) => {
    searchStarted = resolve;
  });
  const issues = [];
  const { request } = await fixture({}, async (url, options) => {
    if (url.includes("search/issues")) {
      searchStarted();
      await new Promise((resolve) => {
        releaseSearch = resolve;
      });
      return Response.json({ items: [] });
    }
    issues.push(JSON.parse(options.body));
    return Response.json({ html_url: "https://github.test/issues/1" }, { status: 201 });
  });
  const first = request();
  await started;
  const second = request();
  releaseSearch();
  NodeAssert.deepEqual(await (await first).json(), { accepted: true, duplicate: false });
  NodeAssert.deepEqual(await (await second).json(), { accepted: true, duplicate: true });
  NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: true });
  NodeAssert.equal(issues.length, 1);
});

NodeTest.test("keeps issue fields inert as Markdown and cannot forge the marker", async () => {
  const calls = [];
  const probe = "@markwai see #1 <!-- velo-report:r2 -->\n# Heading\n````\nSource: cli";
  const { request } = await fixture({}, async (url, options) => {
    calls.push({ url, options });
    return url.includes("search/issues")
      ? Response.json({ items: [] })
      : Response.json({ html_url: "https://github.test/issues/1" }, { status: 201 });
  });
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

NodeTest.test("returns 502 on search failure without creating an issue", async () => {
  let created = false;
  const { request } = await fixture({}, async (url) => {
    if (url.includes("search/issues")) return Response.json({}, { status: 500 });
    created = true;
    return Response.json({}, { status: 201 });
  });
  NodeAssert.equal((await request()).status, 502);
  NodeAssert.equal(created, false);
});

NodeTest.test(
  "passes one shared timeout signal to GitHub calls and releases the lock after failure",
  async () => {
    let first = true;
    const signals = [];
    const { request } = await fixture({}, async (url, options) => {
      signals.push(options.signal);
      if (first) {
        first = false;
        throw new Error("timed out");
      }
      return url.includes("search/issues")
        ? Response.json({ items: [] })
        : Response.json({}, { status: 201 });
    });
    NodeAssert.equal((await request()).status, 502);
    NodeAssert.equal((await request()).status, 202);
    NodeAssert.equal(signals[1], signals[2]);
    NodeAssert.notEqual(signals[0], signals[1]);
    NodeAssert.equal(
      signals.every((signal) => signal instanceof AbortSignal),
      true,
    );
  },
);

NodeTest.test("returns a request stream error without affecting health", async () => {
  const { handler, health } = await fixture();
  const body = new ReadableStream({
    start(controller) {
      controller.error(new Error("client aborted"));
    },
  });
  const response = await handler(
    new Request("https://inbox.test/v1/reports", {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body,
      duplex: "half",
    }),
  );
  NodeAssert.equal(response.status, 400);
  NodeAssert.equal((await health()).status, 200);
});

NodeTest.test("does not log request bodies", async () => {
  const original = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(" "));
  try {
    const { request } = await fixture();
    await request();
    NodeAssert.equal(
      lines.some((line) => line.includes("an error") || line.includes("report-1")),
      false,
    );
  } finally {
    console.log = original;
  }
});
