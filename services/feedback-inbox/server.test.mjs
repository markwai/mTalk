import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import worker, { ReportDedupe, ReportQuota, validatePayload } from "./server.mjs";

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

const automaticPayload = (reportId) => ({
  reportId,
  kind: "bug",
  subject: "automatic",
  userRequested: false,
  source: "mcp",
});

const defaultGithub = async (url) =>
  url.includes("search/issues")
    ? Response.json({ items: [] })
    : Response.json({ html_url: "https://github.test/issues/1" }, { status: 201 });

const makeSqlState = (beforeExec) => {
  const database = new NodeSqlite.DatabaseSync(":memory:");
  const sql = {
    exec(query, ...parameters) {
      beforeExec?.(query, parameters);
      const statement = database.prepare(query);
      if (/^\s*(SELECT|WITH|PRAGMA)\b/iu.test(query)) {
        const rows = statement.all(...parameters);
        return { toArray: () => rows };
      }
      statement.run(...parameters);
      return { toArray: () => [] };
    },
  };
  return {
    database,
    state: {
      storage: {
        sql,
        transactionSync(callback) {
          database.exec("BEGIN IMMEDIATE");
          try {
            const result = callback();
            database.exec("COMMIT");
            return result;
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
        },
      },
    },
  };
};

const makeDurableObjectBinding = (Class, env, onGet = () => {}, sqlOptions) => {
  const instances = new Map();
  const databases = new Set();
  return {
    idFromName: (name) => name,
    get(id) {
      onGet(id);
      let instance = instances.get(id);
      if (instance === undefined) {
        const { database, state } = makeSqlState(sqlOptions);
        databases.add(database);
        instance = new Class(state, env);
        instances.set(id, instance);
      }
      return {
        fetch(input, init) {
          const request = input instanceof Request ? input : new Request(input, init);
          return instance.fetch(request);
        },
      };
    },
    close() {
      for (const database of databases) database.close();
    },
  };
};

async function withFixture(overrides = {}, fetchImpl = defaultGithub, callback, hooks = {}) {
  const env = {
    INBOX_TOKENS: "secret,other",
    GITHUB_TOKEN: "github",
    GITHUB_REPO: "owner/repo",
    ...overrides,
  };
  if (overrides.withoutQuota === true) delete env.RATE_LIMIT;
  if (overrides.withoutDedupe === true) delete env.REPORT_DEDUPE;
  if (env.RATE_LIMIT === undefined && overrides.withoutQuota !== true)
    env.RATE_LIMIT = makeDurableObjectBinding(ReportQuota, env, undefined, hooks.quotaSql);
  if (env.REPORT_DEDUPE === undefined && overrides.withoutDedupe !== true)
    env.REPORT_DEDUPE = makeDurableObjectBinding(
      ReportDedupe,
      env,
      hooks.dedupeOnGet,
      hooks.dedupeSql,
    );
  const request = (body = payload, options = {}) =>
    worker.fetch(
      new Request(`https://inbox.test${options.path ?? "/v1/reports"}`, {
        method: "POST",
        headers: {
          authorization: "Bearer secret",
          "content-type": "application/json",
          ...options.headers,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      env,
    );
  const health = () => worker.fetch(new Request("https://inbox.test/healthz"), env);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await callback({ env, request, health });
  } finally {
    globalThis.fetch = originalFetch;
    env.RATE_LIMIT?.close?.();
    env.REPORT_DEDUPE?.close?.();
  }
}

NodeTest.test("auth, strict validation and body size", async () => {
  await withFixture({}, defaultGithub, async ({ request }) => {
    NodeAssert.equal(
      (await request(payload, { headers: { authorization: "Bearer wrong" } })).status,
      401,
    );
    NodeAssert.equal((await request({ ...payload, extra: true })).status, 400);
    NodeAssert.equal((await request("x".repeat(64 * 1024 + 1))).status, 413);
  });
});

NodeTest.test("accepts every configured token", async () => {
  await withFixture({ INBOX_TOKENS: "first, second" }, defaultGithub, async ({ request }) => {
    NodeAssert.equal(
      (await request(payload, { headers: { authorization: "Bearer second" } })).status,
      202,
    );
  });
});

NodeTest.test("checks auth before counting a request", async () => {
  await withFixture({}, defaultGithub, async ({ request }) => {
    for (let index = 0; index < 31; index += 1)
      NodeAssert.equal(
        (
          await request(automaticPayload(`bad-auth-${index}`), {
            headers: { authorization: "Bearer wrong", "CF-Connecting-IP": "198.51.100.7" },
          })
        ).status,
        401,
      );
    NodeAssert.equal(
      (
        await request(automaticPayload("good-auth"), {
          headers: { "CF-Connecting-IP": "198.51.100.7" },
        })
      ).status,
      202,
    );
  });
});

NodeTest.test("ReportQuota uses the explicit clock and honors a custom window", async () => {
  const { database, state } = makeSqlState();
  try {
    const quota = new ReportQuota(state);
    const call = (body) =>
      quota.fetch(
        new Request("https://inbox.test/quota", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const base = {
      ip: "203.0.113.20",
      ipLimit: 30,
      globalLimit: 200,
      windowMs: 60 * 60 * 1000,
      now: 1_000_000,
    };
    for (let index = 0; index < 30; index += 1) NodeAssert.equal((await call(base)).status, 200);
    NodeAssert.equal((await call(base)).status, 429);
    NodeAssert.equal((await call({ ...base, now: base.now + base.windowMs })).status, 200);
    NodeAssert.equal(database.prepare("SELECT COUNT(*) AS count FROM quota").get().count, 2);
  } finally {
    database.close();
  }

  const { database: customDatabase, state: customState } = makeSqlState();
  try {
    const quota = new ReportQuota(customState);
    const call = (body) =>
      quota.fetch(
        new Request("https://inbox.test/quota", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const base = {
      ip: "203.0.113.21",
      ipLimit: 30,
      globalLimit: 200,
      windowMs: 100,
      now: 10_000,
    };
    for (let index = 0; index < 30; index += 1) NodeAssert.equal((await call(base)).status, 200);
    NodeAssert.equal((await call(base)).status, 429);
    NodeAssert.equal((await call({ ...base, now: base.now + base.windowMs })).status, 200);
  } finally {
    customDatabase.close();
  }
});

NodeTest.test("forwards INBOX_RATE_WINDOW_MS to the quota", async () => {
  const forwarded = [];
  const RATE_LIMIT = {
    idFromName: (name) => name,
    get: () => ({
      async fetch(_input, init) {
        forwarded.push(JSON.parse(init.body).windowMs);
        return Response.json({ allowed: true });
      },
    }),
  };
  await withFixture(
    { INBOX_RATE_WINDOW_MS: "100", RATE_LIMIT },
    defaultGithub,
    async ({ request }) => {
      NodeAssert.equal((await request()).status, 202);
    },
  );
  NodeAssert.deepEqual(forwarded, [100]);
});

NodeTest.test(
  "ignores near matches and embedded IDs, then deduplicates durable replays",
  async () => {
    const issues = [];
    await withFixture(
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
      async ({ request }) => {
        NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: false });
        NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: true });
        NodeAssert.equal(issues.length, 1);
        NodeAssert.match(issues[0].body, /^Report ID: report-1\n/u);
      },
    );
  },
);

NodeTest.test("uses exact first-line matches and preserves the one-hour IP override", async () => {
  await withFixture(
    { INBOX_IP_LIMIT: "1" },
    async (url) => {
      NodeAssert.match(url, /search\/issues/u);
      return Response.json({
        items: [{ body: "other" }, { body: "Report ID: report-1\r\nSource: mcp" }],
      });
    },
    async ({ request }) => {
      NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: true });
      NodeAssert.equal((await request({ ...payload, reportId: "report-2" })).status, 429);
    },
  );
});

NodeTest.test("keeps a created issue delivered when dedupe storage fails", async () => {
  let createCount = 0;
  await withFixture(
    {},
    async (url) => {
      if (url.includes("search/issues"))
        return Response.json({
          items: createCount === 0 ? [] : [{ body: `Report ID: ${payload.reportId}\nSource: mcp` }],
        });
      createCount += 1;
      return Response.json({ html_url: "https://github.test/issues/created" }, { status: 201 });
    },
    async ({ request }) => {
      NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: false });
      NodeAssert.equal(createCount, 1);
      NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: true });
      NodeAssert.equal(createCount, 1);
    },
    {
      dedupeSql: (query) => {
        if (query.includes("INSERT OR IGNORE INTO reports")) throw new Error("store failed");
      },
    },
  );
});

NodeTest.test("keeps a search-found issue delivered when dedupe storage fails", async () => {
  let creates = 0;
  await withFixture(
    {},
    async (url) => {
      if (url.includes("search/issues"))
        return Response.json({ items: [{ body: `Report ID: ${payload.reportId}\nSource: mcp` }] });
      creates += 1;
      return Response.json({ html_url: "https://github.test/issues/never" }, { status: 201 });
    },
    async ({ request }) => {
      NodeAssert.deepEqual(await (await request()).json(), { accepted: true, duplicate: true });
      NodeAssert.equal(creates, 0);
    },
    {
      dedupeSql: (query) => {
        if (query.includes("INSERT OR IGNORE INTO reports")) throw new Error("store failed");
      },
    },
  );
});

NodeTest.test("kill switch is healthy as unavailable and never calls GitHub", async () => {
  let called = false;
  await withFixture(
    { INBOX_DISABLED: "1" },
    async () => {
      called = true;
      return Response.json({});
    },
    async ({ request, health }) => {
      NodeAssert.equal((await health()).status, 200);
      NodeAssert.equal((await request()).status, 503);
      NodeAssert.equal(called, false);
    },
  );
});

NodeTest.test("counts Unicode code points and uses CF-Connecting-IP", async () => {
  NodeAssert.equal(validatePayload({ ...payload, subject: `${"a".repeat(299)}😀` }), true);
  await withFixture({ INBOX_IP_LIMIT: "1" }, defaultGithub, async ({ request }) => {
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
  });
});

NodeTest.test("ignores spoofed x-forwarded-for", async () => {
  await withFixture({ INBOX_IP_LIMIT: "1" }, defaultGithub, async ({ request }) => {
    NodeAssert.equal(
      (
        await request(payload, {
          headers: { "CF-Connecting-IP": "one", "x-forwarded-for": "spoofed-one" },
        })
      ).status,
      202,
    );
    NodeAssert.equal(
      (
        await request(
          { ...payload, reportId: "report-2" },
          { headers: { "CF-Connecting-IP": "one", "x-forwarded-for": "spoofed-two" } },
        )
      ).status,
      429,
    );
    NodeAssert.equal(
      (
        await request(
          { ...payload, reportId: "report-3" },
          { headers: { "CF-Connecting-IP": "two", "x-forwarded-for": "spoofed-one" } },
        )
      ).status,
      202,
    );
  });
});

NodeTest.test("the 31st request from one IP is rejected inside the hour", async () => {
  await withFixture({}, defaultGithub, async ({ request }) => {
    const statuses = [];
    for (let index = 0; index < 31; index += 1)
      statuses.push(
        (
          await request(automaticPayload(`quota-${index}`), {
            headers: { "CF-Connecting-IP": "203.0.113.9" },
          })
        ).status,
      );
    NodeAssert.equal(
      statuses.slice(0, 30).every((status) => status === 202),
      true,
    );
    NodeAssert.equal(statuses[30], 429);
    NodeAssert.equal(
      (
        await request(automaticPayload("quota-other-ip"), {
          headers: { "CF-Connecting-IP": "203.0.113.10" },
        })
      ).status,
      202,
    );
  });
});

NodeTest.test("enforces the global quota override", async () => {
  await withFixture({ INBOX_GLOBAL_LIMIT: "1" }, defaultGithub, async ({ request }) => {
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
});

NodeTest.test("fails closed when quota or dedupe bindings are unavailable", async () => {
  await withFixture({ withoutQuota: true }, defaultGithub, async ({ request }) => {
    NodeAssert.equal((await request()).status, 429);
  });
  await withFixture({ withoutDedupe: true }, defaultGithub, async ({ request }) => {
    NodeAssert.equal((await request()).status, 502);
  });
  const brokenBinding = {
    idFromName: () => "broken",
    get: () => ({
      fetch: async () => {
        throw new Error("binding failed");
      },
    }),
  };
  await withFixture({ RATE_LIMIT: brokenBinding }, defaultGithub, async ({ request }) => {
    NodeAssert.equal((await request()).status, 429);
  });
  await withFixture({ REPORT_DEDUPE: brokenBinding }, defaultGithub, async ({ request }) => {
    NodeAssert.equal((await request()).status, 502);
  });
});

NodeTest.test("coalesces concurrent requests and keeps one issue after a retry", async () => {
  const releaseCreates = [];
  let createsReleased = false;
  let resolveCreateStarted;
  const createStarted = new Promise((resolve) => {
    resolveCreateStarted = resolve;
  });
  let resolveAllDedupe;
  const allDedupeRequested = new Promise((resolve) => {
    resolveAllDedupe = resolve;
  });
  let dedupeGets = 0;
  const issues = [];
  await withFixture(
    {},
    async (url, options) => {
      if (url.includes("search/issues")) return Response.json({ items: [] });
      issues.push(JSON.parse(options.body));
      resolveCreateStarted();
      await new Promise((resolve) => {
        if (createsReleased) resolve();
        else releaseCreates.push(resolve);
      });
      return Response.json({ html_url: "https://github.test/issues/1" }, { status: 201 });
    },
    async ({ request }) => {
      const first = request();
      await createStarted;
      const others = Array.from({ length: 4 }, () => request());
      await allDedupeRequested;
      createsReleased = true;
      releaseCreates.splice(0).forEach((resolve) => resolve());
      const responses = await Promise.all([first, ...others]);
      NodeAssert.deepEqual(
        responses.map((response) => response.status).sort(),
        [200, 200, 200, 200, 202],
      );
      NodeAssert.equal((await (await request()).json()).duplicate, true);
      NodeAssert.equal(issues.length, 1);
    },
    {
      dedupeOnGet: (id) => {
        if (id === payload.reportId && (dedupeGets += 1) === 5) resolveAllDedupe();
      },
    },
  );
});

NodeTest.test("waiters receive 502 after a failed attempt, then a retry succeeds", async () => {
  const releaseSearches = [];
  let searchesReleased = false;
  let resolveSearchStarted;
  const searchStarted = new Promise((resolve) => {
    resolveSearchStarted = resolve;
  });
  let fail = true;
  let resolveSecondDedupe;
  const secondDedupeRequested = new Promise((resolve) => {
    resolveSecondDedupe = resolve;
  });
  let dedupeGets = 0;
  const issues = [];
  await withFixture(
    {},
    async (url, options) => {
      if (url.includes("search/issues")) {
        if (fail) {
          resolveSearchStarted();
          await new Promise((resolve) => {
            if (searchesReleased) resolve();
            else releaseSearches.push(resolve);
          });
          throw new Error("search failed");
        }
        return Response.json({ items: [] });
      }
      issues.push(JSON.parse(options.body));
      return Response.json({ html_url: "https://github.test/issues/1" }, { status: 201 });
    },
    async ({ request }) => {
      const first = request(payload);
      await searchStarted;
      const second = request({ ...payload, reportId: payload.reportId });
      await secondDedupeRequested;
      searchesReleased = true;
      releaseSearches.splice(0).forEach((resolve) => resolve());
      NodeAssert.deepEqual(
        (await Promise.all([first, second])).map((response) => response.status).sort(),
        [502, 502],
      );
      fail = false;
      NodeAssert.equal((await request()).status, 202);
      NodeAssert.equal(issues.length, 1);
    },
    {
      dedupeOnGet: (id) => {
        if (id === payload.reportId && (dedupeGets += 1) === 2) resolveSecondDedupe();
      },
    },
  );
});

NodeTest.test("keeps issue fields inert as Markdown and cannot forge the marker", async () => {
  const calls = [];
  const probe = "@markwai see #1 <!-- velo-report:r2 -->\n# Heading\n````\nSource: cli";
  await withFixture(
    {},
    async (url, options) => {
      calls.push({ url, options });
      return url.includes("search/issues")
        ? Response.json({ items: [] })
        : Response.json({ html_url: "https://github.test/issues/1" }, { status: 201 });
    },
    async ({ request }) => {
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
    },
  );
});

NodeTest.test("returns 502 on search failure without creating an issue", async () => {
  let created = false;
  await withFixture(
    {},
    async (url) => {
      if (url.includes("search/issues")) return Response.json({}, { status: 500 });
      created = true;
      return Response.json({}, { status: 201 });
    },
    async ({ request }) => {
      NodeAssert.equal((await request()).status, 502);
      NodeAssert.equal(created, false);
    },
  );
});

NodeTest.test(
  "passes one shared timeout signal to GitHub calls and releases the lock after failure",
  async () => {
    let first = true;
    const signals = [];
    await withFixture(
      {},
      async (url, options) => {
        signals.push(options.signal);
        if (first) {
          first = false;
          throw new Error("timed out");
        }
        return url.includes("search/issues")
          ? Response.json({ items: [] })
          : Response.json({}, { status: 201 });
      },
      async ({ request }) => {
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
  },
);

NodeTest.test("returns a request stream error without affecting health", async () => {
  await withFixture({}, defaultGithub, async ({ health, env }) => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new Error("client aborted"));
      },
    });
    const response = await worker.fetch(
      new Request("https://inbox.test/v1/reports", {
        method: "POST",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body,
        duplex: "half",
      }),
      env,
    );
    NodeAssert.equal(response.status, 400);
    NodeAssert.equal((await health()).status, 200);
  });
});

NodeTest.test("does not log request bodies on success or failure paths", async () => {
  const originalLog = console.log;
  const originalError = console.error;
  const lines = [];
  console.log = (...args) => lines.push(args.join(" "));
  console.error = (...args) => lines.push(args.join(" "));
  try {
    await withFixture(
      {},
      async (url) => {
        if (url.includes("search/issues")) return Response.json({}, { status: 500 });
        return Response.json({}, { status: 201 });
      },
      async ({ request }) => {
        NodeAssert.equal((await request()).status, 502);
        NodeAssert.equal((await request("x")).status, 400);
      },
    );
    await withFixture({ withoutQuota: true }, defaultGithub, async ({ request }) => {
      NodeAssert.equal((await request(payload)).status, 429);
    });
    const brokenQuota = {
      idFromName: () => "broken",
      get: () => ({ fetch: async () => Response.json({}, { status: 503 }) }),
    };
    await withFixture({ RATE_LIMIT: brokenQuota }, defaultGithub, async ({ request }) => {
      NodeAssert.equal((await request(payload)).status, 429);
    });
    await withFixture({ withoutDedupe: true }, defaultGithub, async ({ request }) => {
      NodeAssert.equal((await request(payload)).status, 502);
    });
    NodeAssert.equal(
      lines.some((line) => line.includes("an error") || line.includes("report-1")),
      false,
    );
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});
