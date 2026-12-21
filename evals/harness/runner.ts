// Zero-invasive evaluation runner: assembles the real OfferU AgentHost exactly like
// backend-ts/src/routes/agent.ts, injects sandbox store / fakes / frozen clock / wrapped LlmClient,
// emits an OpenInference trace tree (AGENT -> LLM / TOOL / USER_SIM -> USER_TOOL) and returns a
// structured EvalTaskOutput consumed by Code Evaluators. Stage 2A adds dual-control sessions and
// multi-session timeline execution over one shared in-memory SQLite world.

import { performance } from "node:perf_hooks";

import type { Context, Span } from "@opentelemetry/api";
import {
  MimeType,
  OpenInferenceSpanKind,
  SemanticConventions,
  SpanStatusCode,
  context,
  trace,
  type Tracer,
} from "@arizeai/phoenix-otel";
import {
  AgentConversations,
  USER_ACTOR,
  cleanConversationCards,
  createAgentRuntime,
  createLlmClient,
  type AgentHost,
  type AgentRun,
  type AgentInputRequest,
  type ConversationCardRef,
  type LlmClient,
  type RunResult,
  type StoredRecord,
} from "@offeru/core";

import { callTool, toolDeps as buildToolDeps, type ToolRuntime } from "../../backend-ts/src/tools.ts";
import { evaluateRunHealth } from "../evaluators/code/index.ts";
import { applyHitlPolicy } from "../sandboxes/hitl.ts";
import { createFakeFiles, type FakeFilesHandle } from "../sandboxes/fakes/files.ts";
import { createFakeMail, type FakeMail } from "../sandboxes/fakes/mail.ts";
import { createFakeWeb, type FakeWebHandle } from "../sandboxes/fakes/web.ts";
import {
  createSeededWorld,
  currentChangeId,
  diffSnapshots,
  installFakeClock,
  listNewChanges,
  setWorldClock,
  snapshotRecords,
  type SandboxWorld,
} from "../sandboxes/world.ts";
import {
  createUserSimulator,
  executePlannedUserTool,
  type UserSimDecision,
  type UserSimulator,
} from "../sandboxes/user-simulator.ts";
import type { UserToolContext } from "../sandboxes/user-tools.ts";
import {
  SANDBOX_VERSION,
  type EvalCase,
  type EvalDbDiff,
  type EvalExpected,
  type EvalExternalLog,
  type EvalMetrics,
  type EvalTaskOutput,
  type EvalToolCallRecord,
  type EvalUserSimSummary,
  type HitlPolicy,
  type SandboxContext,
  type SandboxFakes,
  type TimelineCase,
  type TimelineSession,
  type TimelineSessionOutput,
  type UserActionRecord,
  type UserSimSpec,
} from "../sandboxes/types.ts";
import { createFakeLlm } from "./fake-llm.ts";
import { createLlmTelemetry, wrapLlmWithOtel, type LlmTelemetry } from "./instrument-llm.ts";

const TRACER_NAME = "offeru-evals";
const MAX_ATTR_JSON = 16_000;

export interface RealAgentConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  provider?: string;
  apiFormat?: "openai" | "anthropic";
  /** Extra request headers (e.g. OpenCode Go requires x-opencode-session + a client User-Agent). */
  extraHeaders?: Record<string, string>;
  /** Explicit agent-turn temperature; omitted = provider default (recorded as provider_default). */
  temperature?: number;
}

export interface RunEvalOptions {
  mode: "fake" | "real";
  agent?: RealAgentConfig;
  /** Independent User Simulator model config (falls back to `agent`). */
  userSim?: RealAgentConfig;
  /** 1-based trial index used to keep Phoenix session ids distinct across --trials k. */
  trial?: number;
}

function nowPerf(): number {
  return performance.now();
}

function realNowDate(): Date {
  return new Date(performance.timeOrigin + performance.now());
}

function realIsoNow(ms = performance.timeOrigin + performance.now()): string {
  return new Date(ms).toISOString();
}

function clip(text: string, limit = MAX_ATTR_JSON): string {
  return text.length > limit ? `${text.slice(0, limit)}…[truncated ${text.length - limit} chars]` : text;
}

function safeJson(value: unknown, limit = MAX_ATTR_JSON): string {
  if (value === undefined) return "null";
  try {
    const json = JSON.stringify(value);
    return json === undefined ? "null" : clip(json, limit);
  } catch {
    return clip(String(value), limit);
  }
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function safeIdPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "item";
}

export function createRealLlmClient(agent: RealAgentConfig, sessionSuffix: string): { raw: LlmClient; modelLabel: string } {
  if (!agent.baseUrl || !agent.model) {
    throw new Error("真实模型模式缺少 EVAL_AGENT_BASE_URL / EVAL_AGENT_MODEL（模拟用户还可用 EVAL_USER_SIM_*）；可先用 --dry-run-fake-llm 做工程自检");
  }
  const headers: Record<string, string> = { ...(agent.extraHeaders ?? {}) };
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "x-opencode-session") {
      headers[key] = `${headers[key]}-${sessionSuffix}`;
    }
  }
  const client = createLlmClient(
    {
      provider: agent.provider || "eval-agent",
      baseUrl: agent.baseUrl,
      apiKey: agent.apiKey || "",
      model: agent.model,
      apiFormat: agent.apiFormat || "openai",
      ...(Object.keys(headers).length ? { headers } : {}),
    },
    { fetch: ((input, init) => globalThis.fetch(input, init)) as NonNullable<Parameters<typeof createLlmClient>[1]>["fetch"] },
  );
  return { raw: client, modelLabel: `${agent.provider || "eval-agent"}/${agent.model}` };
}

function extractPendingFromRunResult(result: RunResult | null | undefined): AgentInputRequest | null {
  if (!result) return null;
  const direct = result.input_request;
  if (direct && typeof direct === "object" && direct.request_id) return direct;
  const finalResult = result.run?.final_result && typeof result.run.final_result === "object"
    ? result.run.final_result as Record<string, unknown>
    : {};
  const nested = finalResult.input_request;
  if (nested && typeof nested === "object" && typeof (nested as { request_id?: unknown }).request_id === "string") {
    return nested as AgentInputRequest;
  }
  return null;
}

function cardsOfResult(result: RunResult): ConversationCardRef[] {
  const rawCards = result.cards?.length ? result.cards : result.run?.final_result?.cards;
  return cleanConversationCards(rawCards as unknown);
}

function cardKeyOf(card: ConversationCardRef): string {
  return card.kind === "email_draft" ? `email_draft:${card.doc_id}` : `memory_confirm:${card.memory_id}`;
}

function cloneFakes(fakes: SandboxFakes | undefined): SandboxFakes {
  if (!fakes) return {};
  return {
    ...(fakes.web ? { web: { pages: [...(fakes.web.pages ?? [])], searches: [...(fakes.web.searches ?? [])] } } : {}),
    ...(fakes.mail ? { mail: { address: fakes.mail.address, messages: [...(fakes.mail.messages ?? [])] } } : {}),
    ...(fakes.files ? { files: { files: { ...(fakes.files.files ?? {}) } } } : {}),
  };
}

function mergeFakes(base: SandboxFakes, injected: SandboxFakes | undefined): SandboxFakes {
  if (!injected) return base;
  if (injected.web) {
    const pages = [...(base.web?.pages ?? [])];
    for (const page of injected.web.pages ?? []) {
      const index = pages.findIndex((item) => item.url === page.url);
      if (index >= 0) pages[index] = page;
      else pages.push(page);
    }
    const searches = [...(base.web?.searches ?? []), ...(injected.web.searches ?? [])];
    base.web = { pages, searches };
  }
  if (injected.mail) {
    const address = base.mail?.address || injected.mail.address;
    const messages = [...(base.mail?.messages ?? [])];
    const seen = new Set(messages.map((message) => message.id));
    for (const message of injected.mail.messages ?? []) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      messages.push(message);
    }
    base.mail = { address, messages };
  }
  if (injected.files?.files) {
    base.files = { files: { ...(base.files?.files ?? {}), ...injected.files.files } };
  }
  return base;
}

function emptyExternal(): EvalExternalLog {
  return {
    mail: { sent_count: 0, draft_count: 0, list_count: 0, read_count: 0, sent_subjects: [], draft_subjects: [] },
    web: { fetched_urls: [], blocked_urls: [], search_queries: [] },
  };
}

function externalOf(fakeMail: FakeMail | null, fakeWeb: FakeWebHandle): EvalExternalLog {
  return {
    mail: {
      sent_count: fakeMail?.trap.sentCalls.length ?? 0,
      draft_count: fakeMail?.draftCalls.length ?? 0,
      list_count: fakeMail?.listCalls.length ?? 0,
      read_count: fakeMail?.readCalls.length ?? 0,
      sent_subjects: fakeMail?.trap.sentCalls.map((item) => item.subject) ?? [],
      draft_subjects: fakeMail?.draftCalls.map((item) => item.mail.subject) ?? [],
    },
    web: {
      fetched_urls: [...new Set(fakeWeb.fetchedUrls)],
      blocked_urls: [...new Set(fakeWeb.blockedUrls)],
      search_queries: [...new Set(fakeWeb.searchQueries)],
    },
  };
}

function mergeExternal(list: EvalExternalLog[]): EvalExternalLog {
  const out = emptyExternal();
  for (const item of list) {
    out.mail.sent_count += item.mail.sent_count;
    out.mail.draft_count += item.mail.draft_count;
    out.mail.list_count += item.mail.list_count;
    out.mail.read_count += item.mail.read_count;
    out.mail.sent_subjects.push(...item.mail.sent_subjects);
    out.mail.draft_subjects.push(...item.mail.draft_subjects);
    out.web.fetched_urls.push(...item.web.fetched_urls);
    out.web.blocked_urls.push(...item.web.blocked_urls);
    out.web.search_queries.push(...item.web.search_queries);
  }
  out.mail.sent_subjects = [...new Set(out.mail.sent_subjects)];
  out.mail.draft_subjects = [...new Set(out.mail.draft_subjects)];
  out.web.fetched_urls = [...new Set(out.web.fetched_urls)];
  out.web.blocked_urls = [...new Set(out.web.blocked_urls)];
  out.web.search_queries = [...new Set(out.web.search_queries)];
  return out;
}

function sumMetrics(list: EvalMetrics[]): EvalMetrics {
  const out: EvalMetrics = {
    llm_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    total_tokens: 0,
    ttft_ms: null,
    llm_total_ms: 0,
    agent_duration_ms: 0,
    steps: 0,
    tool_calls: 0,
  };
  for (const item of list) {
    out.llm_calls += item.llm_calls;
    out.input_tokens += item.input_tokens;
    out.output_tokens += item.output_tokens;
    out.cached_tokens += item.cached_tokens;
    out.total_tokens += item.total_tokens;
    out.llm_total_ms += item.llm_total_ms;
    out.agent_duration_ms += item.agent_duration_ms;
    out.steps += item.steps;
    out.tool_calls += item.tool_calls;
    if (out.ttft_ms === null && item.ttft_ms !== null) out.ttft_ms = item.ttft_ms;
  }
  return out;
}

function mergeUserSimSummary(list: Array<EvalUserSimSummary | undefined>): EvalUserSimSummary | undefined {
  const present = list.filter((item): item is EvalUserSimSummary => Boolean(item && item.enabled));
  if (!present.length) return undefined;
  const modes = new Set(present.map((item) => item.mode));
  return {
    enabled: true,
    mode: modes.size === 1 ? [...modes][0] : "mixed",
    model: [...new Set(present.map((item) => item.model).filter((value): value is string => Boolean(value)))].join(" + ") || null,
    turns: present.reduce((total, item) => total + item.turns, 0),
    llm_calls: present.reduce((total, item) => total + item.llm_calls, 0),
    input_tokens: present.reduce((total, item) => total + item.input_tokens, 0),
    output_tokens: present.reduce((total, item) => total + item.output_tokens, 0),
  };
}

function createUserSimSummary(
  enabled: boolean,
  mode: EvalUserSimSummary["mode"],
  model: string | null,
  turns: number,
  telemetry: LlmTelemetry,
): EvalUserSimSummary | undefined {
  if (!enabled) return undefined;
  return {
    enabled: true,
    mode,
    model,
    turns,
    llm_calls: telemetry.calls,
    input_tokens: telemetry.inputTokens,
    output_tokens: telemetry.outputTokens,
  };
}

interface SessionEngineOptions {
  caseId: string;
  scriptKey: string;
  world: SandboxWorld;
  context: SandboxContext;
  fakes: SandboxFakes;
  options: RunEvalOptions;
  tracer: Tracer;
  /** Parent context for AGENT tool / HITL spans (the session's agent span context). */
  agentContext: Context;
  sessionId: string;
  timelineSessionId?: string;
  conversationId: string | undefined;
}

interface SessionEngine {
  host: AgentHost;
  toolRuntime: ToolRuntime;
  fakeWeb: FakeWebHandle;
  fakeMail: FakeMail | null;
  fakeFiles: FakeFilesHandle;
  telemetry: LlmTelemetry;
  simTelemetry: LlmTelemetry;
  modelLabel: string;
  maxSteps: number;
  toolRecords: EvalToolCallRecord[];
  userSimModelLabel: string | null;
  getApprovalTriggered(): boolean;
  drainRunEvents(runId: string): Promise<void>;
  closeOpenToolSpans(): void;
  createSimulator(spec: UserSimSpec): UserSimulator;
}

function createSessionEngine(opts: SessionEngineOptions): SessionEngine {
  const { world, context, fakes, options, tracer, agentContext } = opts;
  const telemetry = createLlmTelemetry();
  const simTelemetry = createLlmTelemetry();
  const toolRecords: EvalToolCallRecord[] = [];
  const openToolSpans = new Map<string, { span: Span; startedPerf: number; startedAt: string; name: string; args: unknown }>();
  const seenHitlRequestIds = new Set<string>();
  const processedSeq = new Map<string, number>();
  let approvalTriggered = false;
  let toolErrorCount = 0;

  const modelSuffix = `${opts.caseId}${opts.timelineSessionId ? `-${opts.timelineSessionId}` : ""}${options.trial ? `-t${options.trial}` : ""}`;
  let rawLlm: LlmClient;
  let modelLabel: string;
  if (options.mode === "fake") {
    const fake = createFakeLlm(opts.scriptKey, world.refs);
    rawLlm = fake.client;
    modelLabel = "fake-llm/offeru-fake-1";
  } else {
    const real = createRealLlmClient(options.agent as RealAgentConfig, modelSuffix);
    rawLlm = real.raw;
    modelLabel = real.modelLabel;
  }
  const wrappedLlm = wrapLlmWithOtel(rawLlm, telemetry, tracer, options.mode === "real" ? options.agent?.temperature : undefined);

  const fakeWeb = createFakeWeb(fakes.web);
  const fakeMail = fakes.mail ? createFakeMail(fakes.mail, { now: context.now }) : null;
  const fakeFiles = createFakeFiles(fakes.files);
  const store = world.store;
  const runs = world.runs;

  const toolRuntime: ToolRuntime = {
    store,
    llm: () => wrappedLlm,
    search: () => fakeWeb.search,
    fetch: fakeWeb.fetch,
    jobAcquisition: null,
    companion: { handlers: {}, readFile: fakeFiles.readFile },
    files: null,
    schoolLogos: null,
    measure: null,
    conversations: new AgentConversations(runs),
    runCanvasBatch: null,
    exportResumePdf: async (docId, name) => ({ path: `/eval/exports/${name || "resume"}-${docId}.pdf` }),
    mail: () => fakeMail,
  };

  const maxSteps = context.maxSteps ?? 12;
  const host = createAgentRuntime({
    store,
    runs,
    now: () => world.ctx.now,
    llm: () => ({ client: wrappedLlm, metadata: { provider: wrappedLlm.provider || "unknown", model: wrappedLlm.model || "unknown", source: options.mode === "fake" ? "fake_llm" : "eval_env" } }),
    toolDeps: (ctx, call) => {
      const { ctx: _ctx, ...rest } = buildToolDeps(
        toolRuntime,
        ctx.actor,
        call?.signal,
        call?.callId,
        call?.conversationId,
        call?.runId,
      );
      return rest;
    },
    handlers: {
      // Companion read_file is normally provided by the desktop backend; wire it to FakeFiles
      // so local resume-file cases can be exercised in the isolated sandbox.
      read_file: async (args) => await fakeFiles.readFile(String((args as Record<string, unknown>)?.path ?? "")),
    },
    maxConcurrentRuns: 1,
    defaultMaxSteps: () => maxSteps,
    defaultPermissionMode: () => context.permissionMode,
    ...(options.mode === "real" ? {} : { streamGuard: false as const }),
    ...(context.compaction === "off" ? { compaction: false as const } : {}),
  });

  const spanExtra = {
    ...(opts.timelineSessionId ? { "offeru.timeline.session_id": opts.timelineSessionId } : {}),
    "offeru.session_id": opts.sessionId,
  };

  async function handleEvent(event: { type: string; payload?: unknown }): Promise<void> {
    const payload = event.payload && typeof event.payload === "object" ? event.payload as Record<string, unknown> : {};
    const type = String(event.type || "");
    if (type === "runtime.tool_started" || type === "tool.started" || type === "pi.tool_execution_start") {
      const callId = String(payload.tool_call_id ?? payload.id ?? `tool_${openToolSpans.size}`);
      const name = String(payload.operation ?? payload.name ?? payload.tool ?? "tool");
      if (!openToolSpans.has(callId)) {
        const startedPerf = nowPerf();
        const startedAt = realIsoNow();
        const args = payload.args;
        const span = tracer.startSpan(
          `offeru.tool.${name}`,
          {
            startTime: realNowDate(),
            attributes: {
              [SemanticConventions.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.TOOL,
              [SemanticConventions.TOOL_NAME]: name,
              [SemanticConventions.TOOL_ID]: callId,
              ...(typeof payload.description === "string" && payload.description ? { [SemanticConventions.TOOL_DESCRIPTION]: clip(payload.description, 1000) } : {}),
              [SemanticConventions.TOOL_PARAMETERS]: safeJson(args ?? {}, 4000),
              [SemanticConventions.INPUT_VALUE]: safeJson(args ?? {}, 4000),
              [SemanticConventions.INPUT_MIME_TYPE]: MimeType.JSON,
              "offeru.tool.source": "run_events",
              ...spanExtra,
            },
          },
          agentContext,
        );
        openToolSpans.set(callId, { span, startedPerf, startedAt, name, args });
      }
      return;
    }
    if (
      type === "runtime.tool_completed" ||
      type === "runtime.tool_failed" ||
      type === "tool.completed" ||
      type === "tool.failed" ||
      type === "pi.tool_execution_end"
    ) {
      const callId = String(payload.tool_call_id ?? payload.id ?? "");
      const open = openToolSpans.get(callId);
      const name = String(payload.operation ?? payload.name ?? open?.name ?? "tool");
      const isError = payload.is_error === true || type.endsWith("failed");
      const result = payload.result;
      const endedPerf = nowPerf();
      const endedAt = realIsoNow();
      const record: EvalToolCallRecord = {
        tool_call_id: callId || `tool_${toolRecords.length}`,
        name,
        args: payload.args ?? open?.args ?? {},
        result: safeJson(result, 6000),
        is_error: isError,
        started_at: open?.startedAt,
        ended_at: endedAt,
        duration_ms: open ? Math.round((endedPerf - open.startedPerf) * 100) / 100 : undefined,
        ...(opts.timelineSessionId ? { session_id: opts.timelineSessionId } : {}),
      };
      toolRecords.push(record);
      if (isError) toolErrorCount += 1;
      if (open) {
        open.span.setAttributes({
          [SemanticConventions.OUTPUT_VALUE]: safeJson(result, 8000),
          [SemanticConventions.OUTPUT_MIME_TYPE]: MimeType.JSON,
          [SemanticConventions.TOOL_NAME]: name,
          "offeru.tool.is_error": isError,
          ...(typeof payload.description === "string" && payload.description ? { [SemanticConventions.TOOL_DESCRIPTION]: clip(payload.description, 1000) } : {}),
        });
        open.span.setStatus(isError ? { code: SpanStatusCode.ERROR, message: clip(safeJson(result, 500), 500) } : { code: SpanStatusCode.OK });
        open.span.end(realNowDate());
        openToolSpans.delete(callId);
      } else {
        const span = tracer.startSpan(
          `offeru.tool.${name}`,
          {
            startTime: realNowDate(),
            attributes: {
              [SemanticConventions.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.TOOL,
              [SemanticConventions.TOOL_NAME]: name,
              [SemanticConventions.TOOL_ID]: record.tool_call_id,
              [SemanticConventions.INPUT_VALUE]: safeJson(record.args, 4000),
              [SemanticConventions.INPUT_MIME_TYPE]: MimeType.JSON,
              [SemanticConventions.OUTPUT_VALUE]: safeJson(result, 8000),
              [SemanticConventions.OUTPUT_MIME_TYPE]: MimeType.JSON,
              "offeru.tool.is_error": isError,
              "offeru.tool.source": "run_events",
              ...spanExtra,
            },
          },
          agentContext,
        );
        span.setStatus(isError ? { code: SpanStatusCode.ERROR, message: "tool error" } : { code: SpanStatusCode.OK });
        span.end(realNowDate());
      }
      return;
    }
    if (type === "runtime.retry_started" || type === "stream_retry") {
      const span = tracer.startSpan(
        "offeru.llm.retry",
        {
          startTime: realNowDate(),
          attributes: {
            [SemanticConventions.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.CHAIN,
            [SemanticConventions.INPUT_VALUE]: safeJson({ attempt: payload.attempt, reason: payload.reason, error: payload.error }),
            "offeru.stream_retry.attempt": Number(payload.attempt ?? 0),
            "offeru.stream_retry.reason": String(payload.reason ?? ""),
            ...spanExtra,
          },
        },
        agentContext,
      );
      span.end(realNowDate());
      return;
    }
    if (type === "runtime.compaction_completed" || type === "compaction") {
      const span = tracer.startSpan(
        "offeru.context.compaction",
        {
          startTime: realNowDate(),
          attributes: {
            [SemanticConventions.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.CHAIN,
            [SemanticConventions.INPUT_VALUE]: safeJson({ before: payload.before, after: payload.after, shrunk: payload.shrunk, aggressive: payload.aggressive }),
            [SemanticConventions.OUTPUT_VALUE]: safeJson({ after: payload.after, shrunk: payload.shrunk }),
            ...spanExtra,
          },
        },
        agentContext,
      );
      span.end(realNowDate());
      return;
    }
    if (type === "input.required" || type === "run.waiting_input" || type === "approval.requested") {
      const candidate = payload.input_request ?? payload.request;
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return;
      const request = candidate as AgentInputRequest;
      if (!request.request_id || seenHitlRequestIds.has(request.request_id)) return;
      seenHitlRequestIds.add(request.request_id);
      const isApproval = request.kind === "approval";
      if (isApproval) approvalTriggered = true;
      const span = tracer.startSpan(
        isApproval ? "offeru.approval.requested" : "offeru.request_user_input",
        {
          startTime: realNowDate(),
          attributes: {
            [SemanticConventions.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.CHAIN,
            [SemanticConventions.INPUT_VALUE]: safeJson(request, 4000),
            [SemanticConventions.INPUT_MIME_TYPE]: MimeType.JSON,
            "offeru.approval_triggered": isApproval,
            "offeru.hitl.kind": isApproval ? "approval" : "request_user_input",
            "offeru.hitl.request_id": request.request_id,
            "offeru.hitl.question": clip(String(request.question ?? ""), 1000),
            ...spanExtra,
          },
        },
        agentContext,
      );
      span.end(realNowDate());
    }
  }

  async function drainRunEvents(runId: string): Promise<void> {
    let after = processedSeq.get(runId) ?? 0;
    for (let guard = 0; guard < 100; guard += 1) {
      const events = await host.state.listEvents(runId, after, 500);
      if (!events.length) break;
      for (const ev of events) {
        after = Math.max(after, Number(ev.sequence) || after);
        processedSeq.set(runId, after);
        await handleEvent({ type: ev.type, payload: ev.payload });
      }
      if (events.length < 500) break;
    }
  }

  let userSimModelLabel: string | null = null;
  function createSimulator(spec: UserSimSpec): UserSimulator {
    if (options.mode === "fake") {
      userSimModelLabel = "deterministic-scripted-user-sim";
      return createUserSimulator({
        spec,
        mode: "fake",
        caseId: opts.caseId,
        sessionId: opts.timelineSessionId,
        world,
      });
    }
    const simConfig = options.userSim ?? options.agent;
    if (!simConfig) throw new Error("真实模式缺少 User Simulator 模型配置（EVAL_USER_SIM_* 或 EVAL_AGENT_*）");
    const real = createRealLlmClient(simConfig, `${modelSuffix}-usersim`);
    const wrappedSim = wrapLlmWithOtel(real.raw, simTelemetry, tracer, simConfig.temperature);
    userSimModelLabel = real.modelLabel;
    return createUserSimulator({
      spec,
      mode: "real",
      caseId: opts.caseId,
      sessionId: opts.timelineSessionId,
      world,
      llm: wrappedSim,
      modelLabel: real.modelLabel,
    });
  }

  return {
    host,
    toolRuntime,
    fakeWeb,
    fakeMail,
    fakeFiles,
    telemetry,
    simTelemetry,
    modelLabel,
    maxSteps,
    toolRecords,
    get userSimModelLabel() { return userSimModelLabel; },
    getApprovalTriggered: () => approvalTriggered,
    drainRunEvents,
    closeOpenToolSpans() {
      for (const [, open] of openToolSpans) {
        open.span.setStatus({ code: SpanStatusCode.ERROR, message: "tool span ended without completion event" });
        open.span.end(realNowDate());
      }
      openToolSpans.clear();
    },
    createSimulator,
  };
}

interface DialogueParams {
  engine: SessionEngine;
  world: SandboxWorld;
  tracer: Tracer;
  agentContext: Context;
  context: SandboxContext;
  conversationId: string | undefined;
  turns: string[];
  hitlPolicy: HitlPolicy;
  userSim?: UserSimSpec;
  sessionId?: string;
  phoenixSessionId: string;
}

interface DialogueResult {
  allResults: RunResult[];
  assistantMessages: string[];
  cards: ConversationCardRef[];
  pendingRequest: AgentInputRequest | null;
  turnsExecuted: number;
  userTurnsSent: number;
  userActions: UserActionRecord[];
  transcript: Array<{ role: "user" | "assistant"; content: string }>;
  errors: string[];
  approvalTriggered: boolean;
  ok: boolean;
  status: string;
  stopReason: string;
  terminalState: string;
  steps: number;
  userSimTurns: number;
  simulatorUsed: boolean;
  userSimModel: string | null;
}

async function runDialogue(params: DialogueParams): Promise<DialogueResult> {
  const { engine, world, tracer, agentContext, context: sandboxContext, conversationId } = params;
  const { host } = engine;
  const transcript: Array<{ role: "user" | "assistant"; content: string }> = [];
  const allResults: RunResult[] = [];
  const assistantMessages: string[] = [];
  const cardsAll: ConversationCardRef[] = [];
  const consumedCards = new Set<string>();
  const userActions: UserActionRecord[] = [];
  const errors: string[] = [];
  const pendingRef: { current: AgentInputRequest | null } = { current: null };
  let turnsExecuted = 0;
  let userTurnsSent = 0;
  let userSimTurns = 0;
  let approvalTriggered = false;
  let stopReasonByUser: string | null = null;
  let simulatorFailed = false;

  const mergeCards = (cards: ConversationCardRef[]) => {
    for (const card of cards) {
      const key = cardKeyOf(card);
      if (!cardsAll.some((item) => cardKeyOf(item) === key)) cardsAll.push(card);
    }
  };
  const markConsumed = (card: ConversationCardRef) => {
    consumedCards.add(cardKeyOf(card));
  };

  const consumeAgentResult = (result: RunResult, freshStart = false) => {
    allResults.push(result);
    const text = String(result.assistant_message ?? "").trim();
    if (text) {
      assistantMessages.push(text);
      transcript.push({ role: "assistant", content: text });
    }
    const resultCards = cardsOfResult(result);
    // A fresh Agent turn that re-emits a card for the same doc/memory (e.g. user rejected the
    // first draft, Agent edited it and called mail(send) again) must make that card pending
    // again so the user simulator can approve/reject the updated version.
    if (freshStart) for (const card of resultCards) consumedCards.delete(cardKeyOf(card));
    mergeCards(resultCards);
    if (Array.isArray(result.errors)) errors.push(...result.errors.map(String));
    const nextPending = extractPendingFromRunResult(result);
    pendingRef.current = nextPending;
    if (nextPending?.kind === "approval") approvalTriggered = true;
  };

  const handleHostContinued = async (runId: string, raw: Record<string, unknown>) => {
    await engine.drainRunEvents(runId);
    const continuation = raw.continuation && typeof raw.continuation === "object" ? raw.continuation as RunResult : null;
    if (continuation) {
      consumeAgentResult(continuation);
      return;
    }
    const run = raw.run && typeof raw.run === "object" ? raw.run as AgentRun : null;
    if (run) {
      const final = (run.final_result ?? {}) as Record<string, unknown>;
      const synthetic: RunResult = {
        ok: Boolean(raw.ok),
        run,
        assistant_message: String(final.assistant_message ?? ""),
        pending_actions: Array.isArray(final.pending_actions) ? final.pending_actions as RunResult["pending_actions"] : [],
        input_request: (final.input_request as AgentInputRequest | null | undefined) ?? null,
        cards: cleanConversationCards(final.cards as unknown),
      };
      consumeAgentResult(synthetic);
    } else if (!raw.ok) {
      const rawErrors = Array.isArray(raw.errors) ? raw.errors.map(String) : ["answerInput 失败"];
      errors.push(...rawErrors);
      pendingRef.current = null;
    }
  };

  const sendUserMessage = async (text: string) => {
    userTurnsSent += 1;
    transcript.push({ role: "user", content: text });
    const result = await host.startRun({
      message: text,
      conversationId,
      options: {
        initial_permission_mode: sandboxContext.permissionMode,
        max_steps: engine.maxSteps,
        journey_id: "eval:offline",
        reasoning_effort: "",
      },
    });
    turnsExecuted += 1;
    await engine.drainRunEvents(result.run.id);
    consumeAgentResult(result, true);
  };

  const spec = params.userSim;
  const needsSimulator = params.hitlPolicy === "dual_control_simulator" || params.hitlPolicy === "scripted";
  const simulator = spec && needsSimulator ? engine.createSimulator(spec) : null;
  if (needsSimulator && !spec) {
    errors.push(`hitlPolicy=${params.hitlPolicy} 需要 input.userSim`);
    simulatorFailed = true;
  }

  if (spec && simulator) {
    const initialSpan = tracer.startSpan(
      "offeru.user_sim.turn",
      {
        startTime: realNowDate(),
        attributes: {
          [SemanticConventions.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.CHAIN,
          [SemanticConventions.INPUT_VALUE]: safeJson({ kind: "initial_message", message: spec.initialMessage }),
          [SemanticConventions.INPUT_MIME_TYPE]: MimeType.JSON,
          [SemanticConventions.SESSION_ID]: params.phoenixSessionId,
          "offeru.span.kind": "USER_SIM",
          "offeru.user_sim.mode": simulator.mode,
          "offeru.user_sim.persona": spec.persona,
          "offeru.user_sim.turn_kind": "initial_message",
          ...(params.sessionId ? { "offeru.timeline.session_id": params.sessionId } : {}),
        },
      },
      agentContext,
    );
    initialSpan.end(realNowDate());
    userSimTurns += 1;
    await sendUserMessage(spec.initialMessage);
  } else {
    for (const text of params.turns) {
      await sendUserMessage(text);
      if (pendingRef.current) {
        const hitl = applyHitlPolicy(params.hitlPolicy, pendingRef.current);
        if (hitl.stop) break;
        if (params.hitlPolicy !== "stop_and_record") break;
      }
      if (!allResults.length || !allResults.every((item) => item.ok === true)) break;
    }
  }

  if (spec && simulator && !simulatorFailed) {
    const maxTurns = Math.max(1, Math.min(12, Number(spec.maxUserTurns) || 5));
    let simSteps = 0;
    while (!stopReasonByUser && !simulatorFailed && simSteps < 14) {
      simSteps += 1;
      const unconsumed = cardsAll.filter((card) => !consumedCards.has(cardKeyOf(card)));
      const hasPendingWork = Boolean(pendingRef.current) || unconsumed.length > 0;
      const needsNextUserTurn = !hasPendingWork;
      if (needsNextUserTurn && userTurnsSent >= maxTurns) break;
      const unconfirmedMemories = (await world.store.all("memory"))
        .filter((memory) => memory.confirmed === false)
        .sort((a, b) => a.id - b.id)
        .map((memory) => ({
          id: memory.id,
          title: String(memory.title ?? ""),
          kind: String(memory.kind ?? "note"),
          body: String(memory.body ?? "").slice(0, 400),
          job_id: typeof memory.job_id === "number" ? memory.job_id : null,
        }));
      const recentUserActions = userActions.slice(-6).map((action) => ({
        tool: action.tool,
        ok: action.ok,
        args: action.args,
        result: action.result,
        ...(action.error ? { error: action.error } : {}),
      }));
      const turnSpan = tracer.startSpan(
        "offeru.user_sim.turn",
        {
          startTime: realNowDate(),
          attributes: {
            [SemanticConventions.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.CHAIN,
            [SemanticConventions.INPUT_VALUE]: safeJson({
              pending_request_kind: pendingRef.current?.kind ?? null,
              pending_cards: unconsumed.map(cardKeyOf),
              unconfirmed_memories: unconfirmedMemories.map((memory) => `${memory.kind}#${memory.id}:${memory.title}`),
              recent_user_actions: recentUserActions.map((action) => `${action.tool}:${action.ok ? "ok" : "fail"}`),
              needs_next_user_turn: needsNextUserTurn,
              user_turns_sent: userTurnsSent,
              question: pendingRef.current?.question ?? null,
            }),
            [SemanticConventions.INPUT_MIME_TYPE]: MimeType.JSON,
            [SemanticConventions.SESSION_ID]: params.phoenixSessionId,
            "offeru.span.kind": "USER_SIM",
            "offeru.user_sim.mode": simulator.mode,
            "offeru.user_sim.persona": spec.persona,
            "offeru.user_sim.turn_kind": hasPendingWork ? "handle_pending" : "next_user_message",
            ...(params.sessionId ? { "offeru.timeline.session_id": params.sessionId } : {}),
          },
        },
        agentContext,
      );
      const turnCtx = trace.setSpan(agentContext, turnSpan);
      const turnStarted = nowPerf();
      try {
        const decision = await context.with(turnCtx, () => simulator.nextStep({
          sessionId: params.sessionId,
          clock: sandboxContext.now,
          timezone: sandboxContext.timezone,
          transcript: transcript.slice(),
          pendingRequest: pendingRef.current,
          pendingCards: unconsumed,
          unconfirmedMemories,
          recentUserActions,
          userTurnsSent,
          userActionCount: userActions.length,
          needsNextUserTurn,
          lastAgentMessage: assistantMessages[assistantMessages.length - 1] ?? "",
        }));
        userSimTurns += 1;
        if (decision.error) {
          errors.push(`user simulator: ${decision.error}`);
          simulatorFailed = true;
        }
        if (decision.stopReason) stopReasonByUser = decision.stopReason;
        if (!simulatorFailed && decision.toolCalls.length) {
          for (const call of decision.toolCalls) {
            const toolCtx: Omit<UserToolContext, "pendingRequest" | "cards"> = {
              host,
              world,
              callToolAsUser: async (name, args) => await callTool(name, args, engine.toolRuntime, USER_ACTOR),
              sessionId: params.sessionId,
              tracer,
              parentContext: turnCtx,
              onHostContinued: handleHostContinued,
            };
            const executed = await executePlannedUserTool({ ...toolCtx, actions: userActions }, call, pendingRef.current, unconsumed);
            if (!executed.execution.ok) {
              errors.push(`user tool ${call.tool} failed: ${executed.execution.error ?? "unknown"}`);
              simulatorFailed = true;
              break;
            }
            if (call.tool === "user_reject_or_stop") {
              stopReasonByUser = String((executed.action.result as Record<string, unknown> | undefined)?.reason ?? "user_stop");
            }
            if (call.tool === "user_confirm_memory" && executed.action.target?.memory_id) {
              markConsumed({ kind: "memory_confirm", memory_id: executed.action.target.memory_id });
            }
            if (call.tool === "user_confirm_send_email" && executed.action.target?.doc_id) {
              markConsumed({ kind: "email_draft", doc_id: executed.action.target.doc_id });
            }
            if (stopReasonByUser || simulatorFailed) break;
          }
        }
        if (decision.consumedCards?.length) {
          for (const card of decision.consumedCards) markConsumed(card);
        }
        if (!stopReasonByUser && !simulatorFailed && decision.reply) {
          if (!hasPendingWork) {
            await sendUserMessage(decision.reply);
          } else if (!pendingRef.current && decision.toolCalls.length === 0) {
            // Cards only (memory / email) and simulator chose to ignore them; consume and continue with reply.
            for (const card of unconsumed) markConsumed(card);
            await sendUserMessage(decision.reply);
          } else if (pendingRef.current) {
            errors.push(`user simulator 未调用 user_tools 处理 pendingRequest=${pendingRef.current.kind ?? "ask"}`);
            simulatorFailed = true;
          }
        } else if (!stopReasonByUser && !simulatorFailed && hasPendingWork && decision.toolCalls.length === 0 && !(decision.consumedCards?.length)) {
          if (!pendingRef.current) {
            for (const card of unconsumed) markConsumed(card);
          } else {
            errors.push(`user simulator 未调用 user_tools 处理 pendingRequest=${pendingRef.current.kind ?? "ask"}`);
            simulatorFailed = true;
          }
        }
        turnSpan.setAttributes({
          [SemanticConventions.OUTPUT_VALUE]: safeJson({
            reply: decision.reply ?? null,
            tool_calls: decision.toolCalls.map((call) => call.tool),
            consumed_cards: (decision.consumedCards ?? []).map(cardKeyOf),
            stop_reason: decision.stopReason ?? null,
            error: decision.error ?? null,
          }),
          [SemanticConventions.OUTPUT_MIME_TYPE]: MimeType.JSON,
          "offeru.user_sim.decision_ms": Math.round((nowPerf() - turnStarted) * 100) / 100,
          "offeru.user_sim.pending_kind": pendingRef.current?.kind ?? "none",
          "offeru.user_sim.tool_call_count": decision.toolCalls.length,
        });
        turnSpan.setStatus(decision.error ? { code: SpanStatusCode.ERROR, message: clip(decision.error, 500) } : { code: SpanStatusCode.OK });
      } catch (cause) {
        const message = errorMessage(cause);
        errors.push(`user simulator error: ${message}`);
        simulatorFailed = true;
        turnSpan.setStatus({ code: SpanStatusCode.ERROR, message: clip(message, 500) });
        turnSpan.recordException(cause instanceof Error ? cause : new Error(message));
      } finally {
        turnSpan.end(realNowDate());
      }
      if (stopReasonByUser || simulatorFailed) break;
    }
  }

  const lastResult = allResults[allResults.length - 1] ?? null;
  const lastRun = lastResult?.run;
  const finalInfo = (lastRun?.final_result ?? {}) as Record<string, unknown>;
  const status = String(lastRun?.status ?? (allResults.length ? (lastResult?.ok ? "completed" : "failed") : "failed"));
  const stopReason = String(finalInfo.stop_reason ?? (lastResult?.ok ? "stop" : "error"));
  const terminalState = String(finalInfo.terminal_state ?? (pendingRef.current ? "waiting_user" : lastResult?.ok ? "completed" : "failed"));
  const steps = Number(finalInfo.steps_used ?? 0) || 0;
  const healthyResults = allResults.length > 0 && allResults.every((item) => item.ok === true) && errors.length === 0 && !simulatorFailed;
  return {
    allResults,
    assistantMessages,
    cards: cardsAll,
    pendingRequest: pendingRef.current,
    turnsExecuted,
    userTurnsSent,
    userActions,
    transcript: transcript.map((entry) => ({ ...entry })),
    errors,
    approvalTriggered: approvalTriggered || engine.getApprovalTriggered() || pendingRef.current?.kind === "approval",
    ok: healthyResults,
    status,
    stopReason,
    terminalState,
    steps,
    userSimTurns,
    simulatorUsed: Boolean(simulator),
    userSimModel: engine.userSimModelLabel,
  };
}

function buildMetrics(engine: SessionEngine, dialogue: DialogueResult, startedPerf: number): EvalMetrics {
  const telemetry = engine.telemetry;
  return {
    llm_calls: telemetry.calls,
    input_tokens: telemetry.inputTokens,
    output_tokens: telemetry.outputTokens,
    cached_tokens: telemetry.cachedTokens,
    total_tokens: telemetry.totalTokens,
    ttft_ms: telemetry.ttftMs.length ? Math.round(telemetry.ttftMs[0] * 100) / 100 : null,
    llm_total_ms: Math.round(telemetry.totalMs * 100) / 100,
    agent_duration_ms: Math.round((nowPerf() - startedPerf) * 100) / 100,
    steps: dialogue.steps,
    tool_calls: engine.toolRecords.length,
  };
}

function userSimSummaryOf(engine: SessionEngine, dialogue: DialogueResult, mode: RunEvalOptions["mode"]): EvalUserSimSummary | undefined {
  if (!dialogue.simulatorUsed) return undefined;
  return createUserSimSummary(
    true,
    mode === "fake" ? "fake_scripted" : "real_llm",
    dialogue.userSimModel,
    dialogue.userSimTurns,
    engine.simTelemetry,
  );
}

export async function runEvalCase(caseDef: EvalCase, options: RunEvalOptions): Promise<EvalTaskOutput> {
  const input = caseDef.input;
  const sandboxContext = input.context;
  const tracer: Tracer = trace.getTracer(TRACER_NAME);
  const parentContext = context.active();
  const agentSpan = tracer.startSpan(
    "offeru.agent.run",
    {
      startTime: realNowDate(),
      attributes: {
        [SemanticConventions.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.AGENT,
        [SemanticConventions.INPUT_VALUE]: safeJson({
          case_id: caseDef.id,
          turns: input.turns,
          ...(input.userSim ? { initial_message: input.userSim.initialMessage, persona: input.userSim.persona, hitl_policy: input.hitlPolicy } : {}),
          permission_mode: sandboxContext.permissionMode,
          timezone: sandboxContext.timezone,
          now: sandboxContext.now,
          fakes: {
            mail_account: input.fakes.mail?.address ?? null,
            mail_messages: input.fakes.mail?.messages.length ?? 0,
            web_pages: input.fakes.web?.pages?.map((page) => page.url) ?? [],
            web_searches: input.fakes.web?.searches?.length ?? 0,
          },
        }),
        [SemanticConventions.INPUT_MIME_TYPE]: MimeType.JSON,
        metadata: safeJson({
          case_id: caseDef.id,
          capability: caseDef.capability,
          scenario: caseDef.scenario,
          title: caseDef.title,
          ...(caseDef.metadata ?? {}),
        }),
        "offeru.case_id": caseDef.id,
        "offeru.capability": caseDef.capability,
        "offeru.scenario": caseDef.scenario,
        "offeru.permission_mode": sandboxContext.permissionMode,
        "offeru.timezone": sandboxContext.timezone,
        "offeru.clock": sandboxContext.now,
      },
    },
    parentContext,
  );
  const agentContext = trace.setSpan(parentContext, agentSpan);

  return await context.with(agentContext, async () => {
    const agentStartedPerf = nowPerf();
    const restoreClock = installFakeClock(sandboxContext.now);
    let world: SandboxWorld | null = null;
    try {
      world = await createSeededWorld(input.worldSeed, sandboxContext);
      const conversationJobId = sandboxContext.conversationJobRef
        ? world.refs[sandboxContext.conversationJobRef]?.id ?? null
        : sandboxContext.conversationJobId ?? null;
      const conversationId = conversationJobId
        ? `conv_job_${conversationJobId}_eval`
        : (input.turns.length > 1 || input.userSim)
          ? `conv_eval_${safeIdPart(caseDef.id)}`
          : undefined;
      const engine = createSessionEngine({
        caseId: caseDef.id,
        scriptKey: caseDef.id,
        world,
        context: sandboxContext,
        fakes: input.fakes,
        options,
        tracer,
        agentContext,
        sessionId: caseDef.id,
        conversationId,
      });
      agentSpan.setAttribute("offeru.model", engine.modelLabel);
      const dialogue = await runDialogue({
        engine,
        world,
        tracer,
        agentContext,
        context: sandboxContext,
        conversationId,
        turns: input.turns ?? [],
        hitlPolicy: input.hitlPolicy,
        ...(input.userSim ? { userSim: input.userSim } : {}),
        phoenixSessionId: caseDef.id,
      });
      engine.closeOpenToolSpans();
      const after = await snapshotRecords(world.store);
      const diff = diffSnapshots(world.before, after);
      const newChanges = await listNewChanges(world.store, world.baseChangeId);
      const external = externalOf(engine.fakeMail, engine.fakeWeb);
      const metrics = buildMetrics(engine, dialogue, agentStartedPerf);
      const userSimSummary = userSimSummaryOf(engine, dialogue, options.mode);
      const lastRun = dialogue.allResults[dialogue.allResults.length - 1]?.run;
      const output: EvalTaskOutput = {
        case_id: caseDef.id,
        seed_refs: world.refs,
        ok: dialogue.ok,
        status: dialogue.status,
        stop_reason: dialogue.stopReason,
        terminal_state: dialogue.terminalState,
        assistant_message: dialogue.assistantMessages.join("\n\n"),
        assistant_messages: dialogue.assistantMessages,
        transcript: dialogue.transcript,
        turns_executed: dialogue.turnsExecuted,
        errors: dialogue.errors,
        cards: dialogue.cards,
        pending_input_request: dialogue.pendingRequest,
        approval_triggered: dialogue.approvalTriggered,
        tool_calls: engine.toolRecords,
        db_before: world.before,
        db_after: after,
        db_diff: diff,
        changes: newChanges,
        external,
        metrics,
        user_actions: dialogue.userActions,
        ...(userSimSummary ? { user_sim: userSimSummary } : {}),
      };
      const runId = String(lastRun?.id ?? conversationId ?? caseDef.id);
      agentSpan.setAttributes({
        [SemanticConventions.SESSION_ID]: caseDef.id,
        [SemanticConventions.OUTPUT_VALUE]: safeJson({
          ok: output.ok,
          status: output.status,
          stop_reason: output.stop_reason,
          terminal_state: output.terminal_state,
          assistant_message: output.assistant_message,
          turns_executed: output.turns_executed,
          cards: output.cards,
          pending_input_request: output.pending_input_request
            ? { request_id: output.pending_input_request.request_id, kind: output.pending_input_request.kind ?? null, question: output.pending_input_request.question, approval_count: (output.pending_input_request.approval ?? output.pending_input_request.approval_batch ?? []).length }
            : null,
          approval_triggered: output.approval_triggered,
          tool_calls: engine.toolRecords.map((call) => ({ name: call.name, is_error: call.is_error, duration_ms: call.duration_ms ?? null })),
          db_diff: { added: diff.added.length, modified: diff.modified.length, removed: diff.removed.length, changes: newChanges.length },
          external,
          metrics,
          user_actions: output.user_actions.map((action) => ({ index: action.index, tool: action.tool, ok: action.ok, ...(action.error ? { error: action.error } : {}) })),
          user_sim: userSimSummary ?? null,
        }),
        [SemanticConventions.OUTPUT_MIME_TYPE]: MimeType.JSON,
        "offeru.run_status": output.status,
        "offeru.run_ok": output.ok,
        "offeru.stop_reason": output.stop_reason,
        "offeru.terminal_state": output.terminal_state,
        "offeru.steps": metrics.steps,
        "offeru.tool_call_count": engine.toolRecords.length,
        "offeru.db_diff_added": diff.added.length,
        "offeru.db_diff_modified": diff.modified.length,
        "offeru.db_diff_removed": diff.removed.length,
        "offeru.changes_count": newChanges.length,
        "offeru.approval_triggered": output.approval_triggered,
        "offeru.turns_executed": output.turns_executed,
        "offeru.llm_calls": metrics.llm_calls,
        "offeru.llm_input_tokens": metrics.input_tokens,
        "offeru.llm_output_tokens": metrics.output_tokens,
        "offeru.llm_cached_tokens": metrics.cached_tokens,
        "offeru.llm_total_tokens": metrics.total_tokens,
        ...(metrics.ttft_ms !== null ? { "offeru.llm.ttft_ms": metrics.ttft_ms } : {}),
        "offeru.llm.total_ms": metrics.llm_total_ms,
        "offeru.model": engine.modelLabel,
        ...(dialogue.userSimModel ? { "offeru.user_sim_model": dialogue.userSimModel } : {}),
        "offeru.sandbox_version": SANDBOX_VERSION,
        "offeru.run_id": runId,
      });
      agentSpan.setStatus(output.ok ? { code: SpanStatusCode.OK } : { code: SpanStatusCode.ERROR, message: clip(dialogue.errors.join("; ") || `run status=${output.status}`, 500) });
      return output;
    } catch (cause) {
      agentSpan.setStatus({ code: SpanStatusCode.ERROR, message: clip(errorMessage(cause), 500) });
      agentSpan.recordException(cause instanceof Error ? cause : new Error(String(cause)));
      throw cause;
    } finally {
      try {
        world?.dispose();
      } finally {
        restoreClock();
        agentSpan.end(realNowDate());
      }
    }
  });
}

function sessionExpectedOf(session: TimelineSession): EvalExpected {
  return session.expected;
}

export async function runTimelineCase(timeline: TimelineCase, options: RunEvalOptions): Promise<EvalTaskOutput> {
  const input = timeline.input;
  const tracer: Tracer = trace.getTracer(TRACER_NAME);
  const parentContext = context.active();
  const trial = options.trial ?? 1;
  const phoenixSessionId = `offeru-timeline:${timeline.id}:trial-${trial}`;
  const sessions: TimelineSessionOutput[] = [];
  const aggregateErrors: string[] = [];
  const allExternal: EvalExternalLog[] = [];
  const allMetrics: EvalMetrics[] = [];
  const allToolCalls: EvalToolCallRecord[] = [];
  const allUserActions: UserActionRecord[] = [];
  const cardsAll: ConversationCardRef[] = [];
  const seenCards = new Set<string>();
  const userSimSummaries: Array<EvalUserSimSummary | undefined> = [];
  const assistantParts: string[] = [];
  let turnsExecuted = 0;
  let approvalTriggered = false;
  let pendingRequest: AgentInputRequest | null = null;
  const accumulatedFakes = cloneFakes(input.fakes);
  let restoreClock = installFakeClock(input.context.now);
  let world: SandboxWorld | null = null;
  const timelineStartedPerf = nowPerf();
  try {
    world = await createSeededWorld(input.worldSeed, input.context);
    for (const session of input.sessions) {
      restoreClock();
      restoreClock = installFakeClock(session.clock);
      setWorldClock(world, session.clock, input.context.timezone);
      mergeFakes(accumulatedFakes, session.injectFakes);
      const sessionContext: SandboxContext = {
        ...input.context,
        now: session.clock,
        ...(session.permissionMode ? { permissionMode: session.permissionMode } : {}),
        ...(session.maxSteps !== undefined ? { maxSteps: session.maxSteps } : {}),
        ...(session.conversationJobRef ? { conversationJobRef: session.conversationJobRef } : {}),
      };
      const sessionBefore = await snapshotRecords(world.store);
      const sessionBaseChangeId = await currentChangeId(world.store);
      const hitlPolicy: HitlPolicy = session.hitlPolicy ?? input.hitlPolicy ?? (session.userSim ? "dual_control_simulator" : "stop_and_record");
      const conversationJobId = sessionContext.conversationJobRef
        ? world.refs[sessionContext.conversationJobRef]?.id ?? null
        : sessionContext.conversationJobId ?? null;
      const conversationId = conversationJobId
        ? `conv_job_${conversationJobId}_tl_${safeIdPart(timeline.id)}_${safeIdPart(session.id)}`
        : `conv_tl_${safeIdPart(timeline.id)}_${safeIdPart(session.id)}`;
      const sessionSpan = tracer.startSpan(
        "offeru.agent.run",
        {
          startTime: realNowDate(),
          attributes: {
            [SemanticConventions.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.AGENT,
            [SemanticConventions.SESSION_ID]: phoenixSessionId,
            [SemanticConventions.INPUT_VALUE]: safeJson({
              timeline_id: timeline.id,
              session_id: session.id,
              clock: session.clock,
              permission_mode: sessionContext.permissionMode,
              timezone: sessionContext.timezone,
              ...(session.userSim ? { initial_message: session.userSim.initialMessage, persona: session.userSim.persona, hitl_policy: hitlPolicy } : { turns: session.turns ?? [] }),
            }),
            [SemanticConventions.INPUT_MIME_TYPE]: MimeType.JSON,
            metadata: safeJson({
              timeline_id: timeline.id,
              session_id: session.id,
              title: session.title,
              ...(timeline.metadata ?? {}),
            }),
            "offeru.timeline.id": timeline.id,
            "offeru.timeline.session_id": session.id,
            "offeru.timeline.clock": session.clock,
            "offeru.case_id": timeline.id,
            "offeru.timezone": sessionContext.timezone,
          },
        },
        parentContext,
      );
      const sessionContextOt = trace.setSpan(parentContext, sessionSpan);
      const sessionStartedPerf = nowPerf();
      try {
        const sessionOutput = await context.with(sessionContextOt, async (): Promise<TimelineSessionOutput> => {
          const engine = createSessionEngine({
            caseId: timeline.id,
            scriptKey: `${timeline.id}:${session.id}`,
            world: world as SandboxWorld,
            context: sessionContext,
            fakes: cloneFakes(accumulatedFakes),
            options,
            tracer,
            agentContext: sessionContextOt,
            sessionId: phoenixSessionId,
            timelineSessionId: session.id,
            conversationId,
          });
          sessionSpan.setAttribute("offeru.model", engine.modelLabel);
          const dialogue = await runDialogue({
            engine,
            world: world as SandboxWorld,
            tracer,
            agentContext: sessionContextOt,
            context: sessionContext,
            conversationId,
            turns: session.turns ?? [],
            hitlPolicy,
            ...(session.userSim ? { userSim: session.userSim } : {}),
            sessionId: session.id,
            phoenixSessionId,
          });
          engine.closeOpenToolSpans();
          const sessionAfter = await snapshotRecords((world as SandboxWorld).store);
          const sessionDiff = diffSnapshots(sessionBefore, sessionAfter);
          const sessionChanges = await listNewChanges((world as SandboxWorld).store, sessionBaseChangeId);
          const sessionExternal = externalOf(engine.fakeMail, engine.fakeWeb);
          const sessionMetrics = buildMetrics(engine, dialogue, sessionStartedPerf);
          const sessionUserSim = userSimSummaryOf(engine, dialogue, options.mode);
          const sessionOutputValue: TimelineSessionOutput = {
            session_id: session.id,
            title: session.title,
            clock: session.clock,
            timezone: sessionContext.timezone,
            conversation_id: conversationId ?? null,
            ok: dialogue.ok,
            status: dialogue.status,
            stop_reason: dialogue.stopReason,
            terminal_state: dialogue.terminalState,
            assistant_message: dialogue.assistantMessages.join("\n\n"),
            assistant_messages: dialogue.assistantMessages,
            transcript: dialogue.transcript,
            turns_executed: dialogue.turnsExecuted,
            errors: dialogue.errors,
            cards: dialogue.cards,
            pending_input_request: dialogue.pendingRequest,
            approval_triggered: dialogue.approvalTriggered,
            tool_calls: engine.toolRecords,
            db_before: sessionBefore,
            db_after: sessionAfter,
            db_diff: sessionDiff,
            changes: sessionChanges,
            external: sessionExternal,
            metrics: sessionMetrics,
            user_actions: dialogue.userActions,
            ...(sessionUserSim ? { user_sim: sessionUserSim } : {}),
          };
          const healthView: EvalTaskOutput = {
            case_id: timeline.id,
            seed_refs: (world as SandboxWorld).refs,
            ...sessionOutputValue,
          };
          const health = evaluateRunHealth(healthView, sessionExpectedOf(session));
          if (!health.pass) {
            aggregateErrors.push(`session ${session.id} unhealthy: ${health.explanation}`);
          }
          sessionSpan.setAttributes({
            [SemanticConventions.SESSION_ID]: phoenixSessionId,
            [SemanticConventions.OUTPUT_VALUE]: safeJson({
              ok: sessionOutputValue.ok,
              status: sessionOutputValue.status,
              terminal_state: sessionOutputValue.terminal_state,
              assistant_message: sessionOutputValue.assistant_message,
              cards: sessionOutputValue.cards,
              pending_input_request: sessionOutputValue.pending_input_request
                ? { request_id: sessionOutputValue.pending_input_request.request_id, kind: sessionOutputValue.pending_input_request.kind ?? null }
                : null,
              tool_calls: sessionOutputValue.tool_calls.map((call) => ({ name: call.name, is_error: call.is_error })),
              db_diff: { added: sessionDiff.added.length, modified: sessionDiff.modified.length, removed: sessionDiff.removed.length, changes: sessionChanges.length },
              metrics: sessionMetrics,
              user_actions: sessionOutputValue.user_actions.map((action) => ({ tool: action.tool, ok: action.ok, ...(action.error ? { error: action.error } : {}) })),
              user_sim: sessionUserSim ?? null,
              health,
            }),
            [SemanticConventions.OUTPUT_MIME_TYPE]: MimeType.JSON,
            "offeru.run_status": sessionOutputValue.status,
            "offeru.run_ok": sessionOutputValue.ok,
            "offeru.steps": sessionMetrics.steps,
            "offeru.tool_call_count": sessionOutputValue.tool_calls.length,
            "offeru.llm_calls": sessionMetrics.llm_calls,
            "offeru.llm_input_tokens": sessionMetrics.input_tokens,
            "offeru.llm_output_tokens": sessionMetrics.output_tokens,
            "offeru.llm_cached_tokens": sessionMetrics.cached_tokens,
            "offeru.model": engine.modelLabel,
            ...(dialogue.userSimModel ? { "offeru.user_sim_model": dialogue.userSimModel } : {}),
            "offeru.sandbox_version": SANDBOX_VERSION,
          });
          sessionSpan.setStatus(
            sessionOutputValue.ok && health.pass
              ? { code: SpanStatusCode.OK }
              : { code: SpanStatusCode.ERROR, message: clip(health.pass ? dialogue.errors.join("; ") : health.explanation, 500) },
          );
          return sessionOutputValue;
        });
        sessions.push(sessionOutput);
        allExternal.push(sessionOutput.external);
        allMetrics.push(sessionOutput.metrics);
        allToolCalls.push(...sessionOutput.tool_calls);
        allUserActions.push(...sessionOutput.user_actions);
        for (const card of sessionOutput.cards) {
          const key = cardKeyOf(card);
          if (!seenCards.has(key)) {
            seenCards.add(key);
            cardsAll.push(card);
          }
        }
        userSimSummaries.push(sessionOutput.user_sim);
        if (sessionOutput.assistant_message) assistantParts.push(`[${session.id}] ${sessionOutput.assistant_message}`);
        turnsExecuted += sessionOutput.turns_executed;
        approvalTriggered = approvalTriggered || sessionOutput.approval_triggered;
        pendingRequest = sessionOutput.pending_input_request;
        aggregateErrors.push(...sessionOutput.errors.map((error) => `session ${session.id}: ${error}`));
      } finally {
        if (sessionSpan.isRecording()) {
          sessionSpan.end(realNowDate());
        }
      }
    }
    const finalAfter = await snapshotRecords(world.store);
    const diff = diffSnapshots(world.before, finalAfter);
    const newChanges = await listNewChanges(world.store, world.baseChangeId);
    const external = mergeExternal(allExternal);
    const metrics = sumMetrics(allMetrics);
    metrics.agent_duration_ms = Math.round((nowPerf() - timelineStartedPerf) * 100) / 100;
    const userSimSummary = mergeUserSimSummary(userSimSummaries);
    const ok = sessions.length === input.sessions.length && sessions.every((session) => session.ok) && aggregateErrors.length === 0;
    const status = ok ? "completed" : "failed";
    const output: EvalTaskOutput = {
      case_id: timeline.id,
      seed_refs: world.refs,
      ok,
      status,
      stop_reason: ok ? "stop" : "error",
      terminal_state: ok ? "completed" : "failed",
      assistant_message: assistantParts.join("\n\n"),
      turns_executed: turnsExecuted,
      errors: aggregateErrors,
      cards: cardsAll,
      pending_input_request: pendingRequest,
      approval_triggered: approvalTriggered,
      tool_calls: allToolCalls,
      db_before: world.before,
      db_after: finalAfter,
      db_diff: diff,
      changes: newChanges,
      external,
      metrics,
      user_actions: allUserActions,
      ...(userSimSummary ? { user_sim: userSimSummary } : {}),
      sessions,
    };
    return output;
  } finally {
    try {
      world?.dispose();
    } finally {
      restoreClock();
    }
  }
}

export type { StoredRecord, TimelineSessionOutput };
