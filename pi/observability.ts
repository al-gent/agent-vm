import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Resolve the pinned telemetry packages independently of Pi's bundled runtime.
const dep = createRequire(join(homedir(), ".local/share/pi-observability/current/package.json"));
const { ROOT_CONTEXT, trace, SpanStatusCode } = dep("@opentelemetry/api");
const { BasicTracerProvider, BatchSpanProcessor } = dep("@opentelemetry/sdk-trace-base");
const { resourceFromAttributes } = dep("@opentelemetry/resources");
const { OTLPTraceExporter } = dep("@opentelemetry/exporter-trace-otlp-proto");
const calendarGet = "tools.google.api.calendar.calendars.calendarCalendarsGet";
const toolPath = (s: unknown): s is string =>
  typeof s === "string" && /^tools(?:\.[a-zA-Z0-9_-]+){1,16}$/.test(s) && s.length <= 200;

const supabaseGet = "tools.supabase.projects.v1GetProject";
function previewText(text: string) {
  const clean = text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[redacted key]")
    .replace(/\b(?:exp_[A-Za-z0-9]{12}|sbp_|sb_secret_|sk-|gh[pousr]_|github_pat_|xox[baprs]-|GOCSPX-|AIza|eyJ[A-Za-z0-9_-]+\.)[A-Za-z0-9._-]+/g, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/_.=~-]+/gi, "$1 [redacted]")
    .replace(/(["']?(?:password|passwd|client[_ -]?secret|(?:access|refresh)[_ -]?token|api[_ -]?key|authorization|token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, "$1[redacted]")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@");
  return clean.length > 4000 ? clean.slice(0, 4000) + " …[truncated]" : clean;
}

function visibleText(content) {
  if (typeof content === "string") return previewText(content);
  if (!Array.isArray(content)) return "";
  return previewText(content.filter(b => b?.type === "text" && typeof b.text === "string")
    .map(b => b.text).join("\n"));
}

function inputSummary(name, args) {
  if (name === "mcp__executor__search") {
    return { query: previewText(String(args?.query ?? "")), namespace: args?.namespace && previewText(String(args.namespace)), limit: args?.limit };
  }
  if (name === "mcp__executor__call") {
    const calls = Array.isArray(args?.calls) ? args.calls : [args?.calls];
    return calls.slice(0, 32).map(c => {
      const path = toolPath(c?.path) ? c.path : undefined;
      const summary: Record<string, unknown> = { path };
      if (path === supabaseGet) {
        const p = c.input?.input ?? c.input;
        const ref = p?.path?.ref ?? p?.ref;
        if (typeof ref === "string" && /^[a-z0-9]{20}$/.test(ref)) summary.projectRef = ref;
      }
      if (path === calendarGet) {
        const p = c.input?.input ?? c.input ?? {};
        const params = p.path ?? p.pathParams ?? p;
        const query = p.query ?? p.queryParams ?? p;
        if (params.calendarId === "primary") summary.calendarId = "primary";
        if (query.fields === "timeZone") summary.fields = "timeZone";
      }
      return summary;
    });
  }
  if (name === "mcp__executor__describe") {
    return { paths: [args?.paths ?? []].flat().filter(toolPath).slice(0, 32) };
  }
  return { argumentCount: Object.keys(args ?? {}).length };
}

function summarizeResult(result, isError, name) {
  const mcp = result?.structuredContent;
  const data = mcp?.structuredContent;
  const run = data?.execution;
  const rows = Array.isArray(run?.value) ? run.value : run?.value ? [run.value] : [];
  const calls = Array.isArray(run?.toolCalls) ? run.toolCalls : [];
  const isFailure = Boolean(isError || mcp?.isError || run?.ok === false ||
    rows.some(r => r?.ok === false) || calls.some(c => ["error", "failure"].includes(c?.outcome)));
  const out: Record<string, unknown> = { outcome: isFailure ? "error" : "completed" };
  if (typeof data?.status === "string") out.outcome = isFailure ? "error" : data.status;
  if (Array.isArray(data?.items)) out.toolPaths = data.items.map(i => i?.path).filter(toolPath).slice(0, 32);
  if (calls.length) out.calls = calls.slice(0, 32).map(c => ({
    path: toolPath(c?.name) ? c.name : undefined, outcome: c?.outcome, durationMs: c?.durationMs,
  }));
  if (name === "mcp__executor__call") {
    const projects = rows.filter(r => r?.path === supabaseGet && r.ok && r.value).map(r => {
      const project = r.value;
      return Object.fromEntries(["id", "ref", "name", "region", "status"].filter(k =>
        typeof project[k] === "string").map(k => [k, previewText(project[k])]));
    });
    if (projects.length) out.projects = projects;
    const values = rows.filter(r => r.path === calendarGet && r.ok);
    for (const r of values) {
      const zone = r.value?.timeZone ?? r.value?.body?.timeZone ?? r.value?.data?.timeZone;
      if (typeof zone === "string" && /^(UTC|GMT|[A-Za-z_]+\/[A-Za-z_/-]+)$/.test(zone)) out.timeZone = zone;
    }
  }
  return { out, isFailure };
}

export default function (pi: ExtensionAPI) {
  const exporter = new OTLPTraceExporter({ url: "http://127.0.0.1:2431/v1/traces", timeoutMillis: 1500 });
  const sdk = new BasicTracerProvider({
    resource: resourceFromAttributes({ "service.name": "agent-vm-pi" }),
    spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis: 500, exportTimeoutMillis: 2000 })],
  });
  const tracer = sdk.getTracer("agent-vm.pi");
  let root, generation;
  let toolCount = 0, toolFailures = 0, modelFailed = false;
  let nextPrompt = "", prompt = "", finalAnswer = "";
  let recentResults: unknown[] = [];
  const tools = new Map<string, any>();
  function child(name, type, parent = root) {
    return tracer.startSpan(name, { attributes: { "langfuse.observation.type": type } },
      trace.setSpan(ROOT_CONTEXT, parent));
  }
  function interrupted(span) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: "interrupted" });
    span.end();
  }
  function finish(aborted) {
    if (!root) return;
    for (const span of tools.values()) interrupted(span);
    tools.clear();
    if (generation) interrupted(generation);
    generation = undefined;
    const outcome = aborted ? "interrupted" : modelFailed ? "model_error" : "completed";
    const output = finalAnswer || { outcome, toolCount, toolErrors: toolFailures };
    root.setAttributes({ "pi.run.outcome": outcome, "langfuse.trace.output": JSON.stringify(output), "pi.tool_count": toolCount, "pi.tool_errors": toolFailures,
      "langfuse.observation.output": JSON.stringify(output) });
    root.setStatus({ code: aborted || modelFailed ? SpanStatusCode.ERROR : SpanStatusCode.OK });
    root.end();
    root = undefined;
  }
  pi.on("before_agent_start", e => {
    nextPrompt = typeof e.prompt === "string" ? previewText(e.prompt) : visibleText(e.message?.content);
  });
  pi.on("agent_start", (_event, ctx) => {
    if (root) return;
    toolCount = toolFailures = 0;
    modelFailed = false;
    prompt = nextPrompt;
    nextPrompt = finalAnswer = "";
    recentResults = [];
    root = tracer.startSpan("Pi run", { attributes: {
      "langfuse.observation.input": JSON.stringify(prompt),
      "langfuse.trace.input": JSON.stringify(prompt),
      "langfuse.observation.type": "agent", "langfuse.session.id": ctx.sessionManager.getSessionId(),
    } }, ROOT_CONTEXT);
  });
  pi.on("before_provider_request", () => {
    if (!root) return;
    if (generation) interrupted(generation);
    generation = child("Model request", "generation");
    generation.setAttribute("langfuse.observation.input", JSON.stringify({
      userRequest: prompt, precedingToolResults: recentResults.slice(-8),
    }));
  });
  pi.on("message_end", event => {
    const m = event.message;
    if (m.role !== "assistant" || !root) return;
    modelFailed = m.stopReason === "error" || m.stopReason === "aborted";
    const answer = visibleText(m.content);
    const actions = (Array.isArray(m.content) ? m.content : []).filter(b => b.type === "toolCall")
      .map(b => ({ tool: b.name, input: inputSummary(b.name, b.arguments) }));
    finalAnswer = actions.length ? "" : answer;
    if (!generation) return;
    generation.setAttribute("langfuse.observation.output", JSON.stringify(
      actions.length ? { text: answer || undefined, toolCalls: actions } : answer || { stopReason: m.stopReason }
    ));
    recentResults = [];
    generation.setAttributes({ "gen_ai.provider.name": m.provider,
      "langfuse.observation.model.name": m.model, "pi.stop_reason": m.stopReason });
    if (m.usage) generation.setAttribute("langfuse.observation.usage_details", JSON.stringify({
      input: m.usage.input, output: m.usage.output, cache_read: m.usage.cacheRead, cache_write: m.usage.cacheWrite,
    }));
    generation.setStatus({ code: modelFailed ? SpanStatusCode.ERROR : SpanStatusCode.OK });
    generation.end();
    generation = undefined;
  });
  pi.on("tool_execution_start", e => {
    if (!root) return;
    const span = child(e.toolName, "tool", tools.get(e.parentToolCallId) ?? root);
    const input = inputSummary(e.toolName, e.args);
    span.setAttribute("langfuse.observation.input", JSON.stringify(input));
    if (Array.isArray(input) && input.length === 1 && input[0]?.path) span.updateName(input[0].path);
    tools.set(e.toolCallId, span);
    toolCount++;
  });
  pi.on("tool_execution_end", e => {
    if (!root) return;
    let span = tools.get(e.toolCallId);
    if (!span) { span = child(e.toolName, "tool"); toolCount++; }
    const { out, isFailure } = summarizeResult(e.result, e.isError, e.toolName);
    if (recentResults.length >= 8) recentResults.shift();
    recentResults.push({ tool: e.toolName, result: out });
    if (isFailure) toolFailures++;
    span.setAttribute("langfuse.observation.output", JSON.stringify(out));
    span.setStatus({ code: isFailure ? SpanStatusCode.ERROR : SpanStatusCode.OK });
    span.end();
    tools.delete(e.toolCallId);
  });
  pi.on("agent_settled", async e => {
    finish(e.aborted);
    await sdk.forceFlush().catch(() => {});
  });
  pi.on("session_shutdown", async () => {
    finish(true);
    await sdk.shutdown().catch(() => {});
  });
}
