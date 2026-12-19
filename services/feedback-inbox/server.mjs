import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeURL from "node:url";

export const MAX_BODY_BYTES = 64 * 1024;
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

const json = (response, status, value) => {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(value));
};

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
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
};

const parseLimit = (env, key, fallback) => {
  const value = Number.parseInt(env[key] ?? "", 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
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

export function createFeedbackInbox({ env = process.env, fetchImpl = fetch } = {}) {
  const tokens = String(env.INBOX_TOKENS ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  const githubApi = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/u, "");
  const repo = String(env.GITHUB_REPO ?? "").trim();
  const githubToken = String(env.GITHUB_TOKEN ?? "").trim();
  const disabled = () => env.INBOX_DISABLED === "1";
  const ipLimit = parseLimit(env, "INBOX_IP_LIMIT", DEFAULT_IP_LIMIT);
  const globalLimit = parseLimit(env, "INBOX_GLOBAL_LIMIT", DEFAULT_GLOBAL_LIMIT);
  const windowMs = parseLimit(env, "INBOX_RATE_WINDOW_MS", DEFAULT_WINDOW_MS);
  const ipBuckets = new Map();
  const globalBucket = [];
  const seen = new Set();
  const inFlight = new Map();

  const prune = (bucket, now) => {
    while (bucket.length > 0 && bucket[0] <= now - windowMs) bucket.shift();
  };
  const limited = (ip, now) => {
    prune(globalBucket, now);
    for (const [key, bucket] of ipBuckets) {
      prune(bucket, now);
      if (bucket.length === 0) ipBuckets.delete(key);
    }
    const bucket = ipBuckets.get(ip) ?? [];
    prune(bucket, now);
    if (bucket.length === 0) ipBuckets.delete(ip);
    else ipBuckets.set(ip, bucket);
    const currentBucket = ipBuckets.get(ip) ?? [];
    if (globalBucket.length >= globalLimit || currentBucket.length >= ipLimit) return true;
    globalBucket.push(now);
    currentBucket.push(now);
    ipBuckets.set(ip, currentBucket);
    return false;
  };
  const remember = (id) => {
    seen.delete(id);
    seen.add(id);
    while (seen.size > 1000) seen.delete(seen.keys().next().value);
  };
  const authorizationValid = (request) => {
    const header = request.headers.authorization ?? "";
    if (!header.startsWith("Bearer ")) return false;
    const supplied = header.slice(7);
    return tokens.some((token) => tokenEqual(supplied, token));
  };

  const findExisting = async (payload, signal) => {
    const query = encodeURIComponent(`repo:${repo} is:issue in:body "${payload.reportId}"`);
    const response = await fetchImpl(`${githubApi}/search/issues?q=${query}`, {
      signal,
      headers: {
        authorization: `Bearer ${githubToken}`,
        accept: "application/vnd.github+json",
        "user-agent": "velo-feedback-inbox",
      },
    });
    if (!response.ok) {
      console.error("github search failed", { status: response.status, kind: "search" });
      throw new Error("GitHub search failed");
    }
    const { items } = await response.json();
    // Only the first line is ours. A quoted report or a field can contain another ID.
    return items.some(
      (issue) => issue.body?.split(/\r?\n/u, 1)[0] === issueMarker(payload.reportId),
    );
  };

  const fileIssue = async (payload) => {
    if (!repo || !githubToken) throw new Error("GitHub sink is not configured");
    const signal = AbortSignal.timeout(8_000);
    if (await findExisting(payload, signal)) return { duplicate: true };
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
    return { duplicate: false };
  };

  const readBody = async (request) => {
    const declared = Number.parseInt(request.headers["content-length"] ?? "", 10);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of request) {
        size += Buffer.byteLength(chunk);
        if (size > MAX_BODY_BYTES) return null;
        chunks.push(chunk);
      }
    } catch {
      throw new Error("request_stream_failed");
    }
    return Buffer.concat(chunks).toString("utf8");
  };

  const handle = async (request, response) => {
    if (request.method === "GET" && request.url === "/healthz") {
      return json(response, 200, { ok: true, disabled: disabled() });
    }
    if (request.method !== "POST" || request.url !== "/v1/reports")
      return json(response, 404, { error: "not_found" });
    if (disabled()) return json(response, 503, { error: "disabled" });
    if (!authorizationValid(request)) return json(response, 401, { error: "unauthorized" });
    const ip = env.FLY_APP_NAME
      ? (request.headers["fly-client-ip"] ?? request.socket.remoteAddress ?? "unknown")
      : (request.socket.remoteAddress ?? "unknown");
    if (limited(ip, Date.now())) return json(response, 429, { error: "rate_limited" });
    let text;
    try {
      text = await readBody(request);
    } catch {
      return json(response, 400, { error: "request_stream_failed" });
    }
    if (text === null) return json(response, 413, { error: "body_too_large" });
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return json(response, 400, { error: "invalid_json" });
    }
    if (!validatePayload(payload)) return json(response, 400, { error: "invalid_payload" });
    const duplicate = { accepted: true, duplicate: true };
    if (seen.has(payload.reportId)) return json(response, 200, duplicate);
    const pending = inFlight.get(payload.reportId);
    if (pending !== undefined) {
      try {
        await pending;
        return json(response, 200, duplicate);
      } catch {
        return json(response, 502, { error: "sink_unavailable" });
      }
    }
    const operation = fileIssue(payload);
    inFlight.set(payload.reportId, operation);
    try {
      const responseBody = await operation;
      remember(payload.reportId);
      return json(response, 202, { accepted: true, ...responseBody });
    } catch {
      return json(response, 502, { error: "sink_unavailable" });
    } finally {
      inFlight.delete(payload.reportId);
    }
  };
  const handler = async (request, response) => {
    try {
      return await handle(request, response);
    } catch {
      if (!response.headersSent) return json(response, 502, { error: "sink_unavailable" });
      response.destroy();
    }
  };
  return { handler, server: () => NodeHttp.createServer(handler) };
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const port = Number.parseInt(process.env.PORT ?? "8080", 10);
  createFeedbackInbox()
    .server()
    .listen(port, "0.0.0.0", () => {});
}
