const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_IP_LIMIT = 30;
const DEFAULT_GLOBAL_LIMIT = 200;
const DEFAULT_WINDOW_MS = 60 * 60 * 1000;
const VALID_KINDS = new Set(["bug", "confusing", "missing_capability", "wrong_docs", "other"]);
const VALID_SOURCES = new Set(["mcp", "cli"]);
const TRACE_ENTRY_KEYS = new Set([
  "turn",
  "type",
  "tool",
  "outcome",
  "durationMs",
  "length",
  "text",
]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const json = (status, value) =>
  new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

const hasOnly = (value, keys) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.has(key));

const stringField = (value, max = 300) =>
  typeof value === "string" && Array.from(value).length <= max;

function validTrace(trace) {
  if (!hasOnly(trace, new Set(["turns", "textTurns", "truncated", "entries"]))) return false;
  if (
    !Number.isInteger(trace.turns) ||
    trace.turns < 1 ||
    !Number.isInteger(trace.textTurns) ||
    trace.textTurns < 0 ||
    typeof trace.truncated !== "boolean" ||
    !Array.isArray(trace.entries) ||
    trace.entries.length > 80
  )
    return false;
  return trace.entries.every((entry) => {
    if (
      !hasOnly(entry, TRACE_ENTRY_KEYS) ||
      !Number.isInteger(entry.turn) ||
      entry.turn < 1 ||
      !["user", "assistant", "tool"].includes(entry.type)
    )
      return false;
    if (entry.tool !== undefined && !stringField(entry.tool, 200)) return false;
    if (entry.outcome !== undefined && !["ok", "error", "unfinished"].includes(entry.outcome))
      return false;
    if (
      entry.durationMs !== undefined &&
      (!Number.isInteger(entry.durationMs) || entry.durationMs < 0)
    )
      return false;
    if (entry.length !== undefined && (!Number.isInteger(entry.length) || entry.length < 0))
      return false;
    return entry.text === undefined || stringField(entry.text, 1000);
  });
}

export function validatePayload(value) {
  const keys = new Set([
    "reportId",
    "kind",
    "subject",
    "userRequested",
    "source",
    "provider",
    "model",
    "errorCode",
    "expected",
    "actual",
    "workaround",
    "trace",
  ]);
  if (
    !hasOnly(value, keys) ||
    !stringField(value.reportId, 200) ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value.reportId)
  )
    return false;
  if (
    !VALID_KINDS.has(value.kind) ||
    !stringField(value.subject, 300) ||
    typeof value.userRequested !== "boolean" ||
    !VALID_SOURCES.has(value.source)
  )
    return false;
  for (const key of ["provider", "model", "errorCode"])
    if (value[key] !== undefined && !stringField(value[key], 200)) return false;
  if (value.userRequested) {
    if (
      !stringField(value.expected) ||
      !stringField(value.actual) ||
      !stringField(value.workaround)
    )
      return false;
    if (value.trace !== undefined && (value.trace === null || !validTrace(value.trace)))
      return false;
    return true;
  }
  return (
    value.expected === undefined &&
    value.actual === undefined &&
    value.workaround === undefined &&
    value.trace === undefined
  );
}

const tokenEqual = (left, right) => {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const length = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let index = 0; index < length; index += 1) difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return difference === 0;
};

const issueMarker = (id) => `Report ID: ${id}`;

const markdownFence = (value) => {
  const runs = String(value).match(/`+/g) ?? [];
  return "`".repeat(Math.max(3, ...runs.map((run) => run.length)) + 1);
};

const safeText = (value) => String(value).replaceAll("<!--", "<\\!--");

const fenced = (label, value) => {
  const text = safeText(value);
  const fence = markdownFence(text);
  return `${label}:\n${fence}\n${text}\n${fence}`;
};

const issueTitle = (value) =>
  Array.from(
    `[${value.kind}] ${value.subject
      .replace(/[\r\n]+/gu, " ")
      .replaceAll("<!--", "<\\!--")
      .replace(/[@#`]/gu, "")}`.replace(/[\u0000-\u001f\u007f]/gu, " "),
  )
    .slice(0, 200)
    .join("");

function issueBody(payload) {
  const lines = [
    issueMarker(payload.reportId),
    `Source: ${payload.source}`,
    `Requested by user: ${payload.userRequested ? "yes" : "no"}`,
    fenced("Kind", payload.kind),
    fenced("Subject", payload.subject),
    payload.provider === undefined ? undefined : fenced("Provider", payload.provider),
    payload.model === undefined ? undefined : fenced("Model", payload.model),
    payload.errorCode === undefined ? undefined : fenced("Failure code", payload.errorCode),
    "",
    payload.expected === undefined ? undefined : fenced("Expected", payload.expected),
    payload.actual === undefined ? undefined : fenced("Happened", payload.actual),
    payload.workaround === undefined ? undefined : fenced("Workaround", payload.workaround),
    payload.trace === undefined ? undefined : fenced("Trace", JSON.stringify(payload.trace)),
  ].filter((line) => line !== undefined);
  return lines.join("\n");
}

export async function fileFeedbackIssue(payload, { env = {}, fetchImpl = fetch } = {}) {
  const githubApi = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/u, "");
  const repo = String(env.GITHUB_REPO ?? "").trim();
  const githubToken = String(env.GITHUB_TOKEN ?? "").trim();
  if (!repo || !githubToken) throw new Error("GitHub sink is not configured");

  const signal = AbortSignal.timeout(8_000);
  const query = encodeURIComponent(`repo:${repo} is:issue in:body "${payload.reportId}"`);
  const search = await fetchImpl(`${githubApi}/search/issues?q=${query}`, {
    signal,
    headers: {
      authorization: `Bearer ${githubToken}`,
      accept: "application/vnd.github+json",
      "user-agent": "velo-feedback-inbox",
    },
  });
  if (!search.ok) {
    console.error("github search failed", { status: search.status, kind: "search" });
    throw new Error("GitHub search failed");
  }
  const { items } = await search.json();
  // Only the first line is ours. A quoted report or a field can contain another ID.
  if (items.some((issue) => issue.body?.split(/\r?\n/u, 1)[0] === issueMarker(payload.reportId))) {
    return { duplicate: true };
  }

  const response = await fetchImpl(`${githubApi}/repos/${repo}/issues`, {
    signal,
    method: "POST",
    headers: {
      authorization: `Bearer ${githubToken}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "velo-feedback-inbox",
    },
    body: JSON.stringify({
      title: issueTitle(payload),
      body: issueBody(payload),
      labels: [`feedback:${payload.kind}`, `source:${payload.source}`],
    }),
  });
  if (!response.ok) {
    console.error("github issue creation failed", { status: response.status, kind: "create" });
    throw new Error("GitHub issue creation failed");
  }
  let issueUrl;
  try {
    const created = await response.json();
    if (typeof created.html_url === "string") issueUrl = created.html_url;
  } catch {
    // GitHub can return an empty body while the issue has still been created.
  }
  return { duplicate: false, issueUrl };
}

export class ReportQuota {
  constructor(state) {
    this.state = state;
    this.initializationError = null;
    try {
      this.state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS quota (scope TEXT NOT NULL, quota_key TEXT NOT NULL, occurred_at INTEGER NOT NULL)",
      );
      this.state.storage.sql.exec(
        "CREATE INDEX IF NOT EXISTS quota_occurred_at ON quota (occurred_at)",
      );
      this.state.storage.sql.exec(
        "CREATE INDEX IF NOT EXISTS quota_scope_key_time ON quota (scope, quota_key, occurred_at)",
      );
    } catch (error) {
      this.initializationError = error;
    }
  }

  async fetch(request) {
    if (this.initializationError !== null) return json(502, { error: "quota_unavailable" });
    try {
      const body = await request.json();
      const now = Number(body.now);
      const windowMs = Number(body.windowMs);
      const ipLimit = Number(body.ipLimit);
      const globalLimit = Number(body.globalLimit);
      if (
        !Number.isSafeInteger(now) ||
        !Number.isSafeInteger(windowMs) ||
        windowMs <= 0 ||
        !Number.isSafeInteger(ipLimit) ||
        ipLimit <= 0 ||
        !Number.isSafeInteger(globalLimit) ||
        globalLimit <= 0 ||
        typeof body.ip !== "string"
      )
        return json(502, { error: "quota_unavailable" });

      const result = this.state.storage.transactionSync(() => {
        this.state.storage.sql.exec("DELETE FROM quota WHERE occurred_at <= ?", now - windowMs);
        const globalCount = Number(
          this.state.storage.sql
            .exec(
              "SELECT COUNT(*) AS count FROM quota WHERE scope = 'global' AND quota_key = 'all' AND occurred_at > ?",
              now - windowMs,
            )
            .toArray()[0]?.count,
        );
        const ipCount = Number(
          this.state.storage.sql
            .exec(
              "SELECT COUNT(*) AS count FROM quota WHERE scope = 'ip' AND quota_key = ? AND occurred_at > ?",
              body.ip,
              now - windowMs,
            )
            .toArray()[0]?.count,
        );
        if (globalCount >= globalLimit || ipCount >= ipLimit) return { allowed: false };

        this.state.storage.sql.exec(
          "INSERT INTO quota (scope, quota_key, occurred_at) VALUES ('global', 'all', ?)",
          now,
        );
        this.state.storage.sql.exec(
          "INSERT INTO quota (scope, quota_key, occurred_at) VALUES ('ip', ?, ?)",
          body.ip,
          now,
        );
        return { allowed: true };
      });
      return json(result.allowed ? 200 : 429, { allowed: result.allowed });
    } catch (error) {
      console.error("quota operation failed", { error: String(error) });
      return json(502, { error: "quota_unavailable" });
    }
  }
}

// ReportDedupe stays plain so Node tests can import this module without cloudflare:workers.
export class ReportDedupe {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.inFlight = new Map();
    this.initializationError = null;
    try {
      this.state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS reports (report_id TEXT PRIMARY KEY, issue_url TEXT)",
      );
    } catch (error) {
      this.initializationError = error;
    }
  }

  async fetch(request) {
    let payload;
    try {
      payload = await request.json();
    } catch {
      return json(400, { error: "invalid_json" });
    }
    if (this.initializationError !== null) return json(502, { error: "sink_unavailable" });

    let existing;
    try {
      existing = this.state.storage.sql
        .exec("SELECT issue_url FROM reports WHERE report_id = ?", payload.reportId)
        .toArray()[0];
    } catch (error) {
      console.error("dedupe lookup failed", { error: String(error) });
      return json(502, { error: "sink_unavailable" });
    }
    if (existing !== undefined) return json(200, { duplicate: true, replay: true });

    const pending = this.inFlight.get(payload.reportId);
    if (pending !== undefined) {
      try {
        await pending;
        return json(200, { duplicate: true, replay: true });
      } catch {
        return json(502, { error: "sink_unavailable" });
      }
    }

    const operation = Promise.resolve().then(async () => {
      const result = await fileFeedbackIssue(payload, { env: this.env });
      try {
        this.state.storage.sql.exec(
          "INSERT OR IGNORE INTO reports (report_id, issue_url) VALUES (?, ?)",
          payload.reportId,
          result.issueUrl ?? null,
        );
      } catch (error) {
        console.error("dedupe store failed", { error: String(error) });
      }
      return result;
    });
    this.inFlight.set(payload.reportId, operation);
    try {
      const result = await operation;
      return json(200, { duplicate: result.duplicate, replay: false });
    } catch (error) {
      console.error("dedupe operation failed", { error: String(error) });
      return json(502, { error: "sink_unavailable" });
    } finally {
      if (this.inFlight.get(payload.reportId) === operation) this.inFlight.delete(payload.reportId);
    }
  }
}

const readBody = async (request) => {
  const declared = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(chunk);
    }
  } catch {
    throw new Error("request_stream_failed");
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decoder.decode(bytes);
};

const parseLimit = (env, key, fallback) => {
  const value = Number.parseInt(env[key] ?? "", 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const quotaAllowed = async (binding, { ip, ipLimit, globalLimit, windowMs }) => {
  if (binding === undefined) {
    console.error("quota check failed", { status: 503 });
    return false;
  }
  try {
    const id = binding.idFromName("quota");
    const stub = binding.get(id);
    const response = await stub.fetch("https://velo-feedback-inbox.internal/quota", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ip, ipLimit, globalLimit, windowMs, now: Date.now() }),
    });
    if (!response.ok) {
      if (response.status !== 429) console.error("quota check failed", { status: response.status });
      return false;
    }
    const result = await response.json();
    if (result?.allowed !== true) {
      console.error("quota check failed", { status: 502 });
      return false;
    }
    return true;
  } catch {
    console.error("quota check failed", { status: 502 });
    return false;
  }
};

const processWithDedupe = async (payload, binding) => {
  if (binding === undefined) throw new Error("Dedupe binding is not configured");
  const id = binding.idFromName(payload.reportId);
  const stub = binding.get(id);
  const response = await stub.fetch("https://velo-feedback-inbox.internal/process", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error("Dedupe operation failed");
  const result = await response.json();
  if (typeof result?.duplicate !== "boolean" || typeof result?.replay !== "boolean")
    throw new Error("Invalid dedupe response");
  return result;
};

export function createFeedbackInbox({
  env = {},
  quotaBinding = env.RATE_LIMIT,
  dedupeBinding = env.REPORT_DEDUPE,
} = {}) {
  const tokens = String(env.INBOX_TOKENS ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  const disabled = () => env.INBOX_DISABLED === "1";
  const ipLimit = parseLimit(env, "INBOX_IP_LIMIT", DEFAULT_IP_LIMIT);
  const globalLimit = parseLimit(env, "INBOX_GLOBAL_LIMIT", DEFAULT_GLOBAL_LIMIT);
  const windowMs = parseLimit(env, "INBOX_RATE_WINDOW_MS", DEFAULT_WINDOW_MS);
  const authorizationValid = (request) => {
    const header = request.headers.get("authorization") ?? "";
    if (!header.startsWith("Bearer ")) return false;
    const supplied = header.slice(7);
    let valid = false;
    for (const token of tokens) valid = tokenEqual(supplied, token) || valid;
    return valid;
  };

  return async (request) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/healthz" && url.search === "")
      return json(200, { ok: true, disabled: disabled() });
    if (request.method !== "POST" || url.pathname !== "/v1/reports" || url.search !== "")
      return json(404, { error: "not_found" });
    if (disabled()) return json(503, { error: "disabled" });
    if (!authorizationValid(request)) return json(401, { error: "unauthorized" });
    const ip = request.headers.get("CF-Connecting-IP")?.trim() || "unknown";
    if (!(await quotaAllowed(quotaBinding, { ip, ipLimit, globalLimit, windowMs })))
      return json(429, { error: "rate_limited" });

    let text;
    try {
      text = await readBody(request);
    } catch {
      return json(400, { error: "request_stream_failed" });
    }
    if (text === null) return json(413, { error: "body_too_large" });
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return json(400, { error: "invalid_json" });
    }
    if (!validatePayload(payload)) return json(400, { error: "invalid_payload" });

    try {
      const result = await processWithDedupe(payload, dedupeBinding);
      const body = { accepted: true, duplicate: result.duplicate };
      return json(result.replay ? 200 : 202, body);
    } catch {
      return json(502, { error: "sink_unavailable" });
    }
  };
}

const worker = {
  fetch(request, env, _ctx) {
    return createFeedbackInbox({
      env,
      quotaBinding: env.RATE_LIMIT,
      dedupeBinding: env.REPORT_DEDUPE,
    })(request);
  },
};

export default worker;
