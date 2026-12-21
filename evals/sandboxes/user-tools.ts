// Stage 2A dual-control user tools. A simulated user is NOT allowed to mutate the sandbox by
// chatting: every state change (answering an input request, approving/denying an approval card,
// confirming a candidate memory, confirming an email send, stopping) must go through one of
// these five restricted tools and is executed with actor = USER_ACTOR ("你").

import { performance } from "node:perf_hooks";

import type { Context, Span } from "@opentelemetry/api";
import {
  MimeType,
  OpenInferenceSpanKind,
  SemanticConventions,
  SpanStatusCode,
  type Tracer,
} from "@arizeai/phoenix-otel";
import {
  USER_ACTOR,
  type AgentHost,
  type AgentInputRequest,
  type ConversationCardRef,
  type LlmToolSpec,
  type StoredRecord,
} from "@offeru/core";

import type { SandboxWorld } from "./world.ts";
import type { UserActionRecord, UserToolName } from "./types.ts";

export const USER_TOOL_NAMES: readonly UserToolName[] = [
  "user_answer_input",
  "user_decide_approval",
  "user_confirm_memory",
  "user_confirm_send_email",
  "user_reject_or_stop",
];

function realNowDate(): Date {
  return new Date(performance.timeOrigin + performance.now());
}

function clip(text: string, limit = 8000): string {
  return text.length > limit ? `${text.slice(0, limit)}…[truncated ${text.length - limit} chars]` : text;
}

function safeJson(value: unknown, limit = 8000): string {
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

export interface UserToolContext {
  host: AgentHost;
  world: SandboxWorld;
  /** Call a core tool with actor = USER_ACTOR (used by memory confirmation and email send). */
  callToolAsUser(name: string, args: Record<string, unknown>): Promise<unknown>;
  /** Current pending request (if any) used when args omit request_id/run_id. */
  pendingRequest?: AgentInputRequest | null;
  /** Pending conversation cards visible to the user (used to resolve memory/doc ids safely). */
  cards?: ConversationCardRef[];
  sessionId?: string;
  tracer?: Tracer;
  parentContext?: Context;
  /** Called after host.answerInput succeeds so the runner can drain events / merge continuation. */
  onHostContinued?: (runId: string, raw: Record<string, unknown>) => Promise<void> | void;
}

export interface UserToolExecution {
  ok: boolean;
  result: unknown;
  error?: string;
}

export interface ExecutedUserTool {
  execution: UserToolExecution;
  action: UserActionRecord;
}

function compactHostAnswer(raw: Record<string, unknown>): Record<string, unknown> {
  const run = raw.run && typeof raw.run === "object" ? raw.run as Record<string, unknown> : undefined;
  const continuation = raw.continuation && typeof raw.continuation === "object" ? raw.continuation as Record<string, unknown> : undefined;
  const finalResult = run?.final_result && typeof run.final_result === "object" ? run.final_result as Record<string, unknown> : {};
  const pending = (continuation?.input_request && typeof continuation.input_request === "object"
    ? continuation.input_request as Record<string, unknown>
    : finalResult.input_request && typeof finalResult.input_request === "object"
      ? finalResult.input_request as Record<string, unknown>
      : null);
  return {
    ok: Boolean(raw.ok),
    duplicate: Boolean(raw.duplicate),
    run_id: typeof run?.id === "string" ? run.id : null,
    run_status: typeof run?.status === "string" ? run.status : null,
    continuation_ok: continuation ? Boolean(continuation.ok) : null,
    pending_request_kind: pending ? String(pending.kind ?? "ask") : null,
    warnings: Array.isArray(raw.warnings) ? raw.warnings.map(String) : [],
    ...(raw.ok ? {} : { errors: Array.isArray(raw.errors) ? raw.errors.map(String) : [] }),
  };
}

async function resolvePendingRequest(ctx: UserToolContext, args: Record<string, unknown>): Promise<AgentInputRequest | null> {
  const requestedId = typeof args.request_id === "string" && args.request_id.trim() ? args.request_id.trim() : "";
  if (requestedId) {
    if (ctx.pendingRequest?.request_id === requestedId) return ctx.pendingRequest;
    const stored = await ctx.host.state.store.getInputRequest(requestedId);
    if (stored) return stored;
  }
  return ctx.pendingRequest ?? null;
}

function approvalDecisionIds(request: AgentInputRequest): string[] {
  const visible = request.approval ?? [];
  if (visible.length) return visible.map((item) => item.tool_call_id);
  return (request.approval_batch ?? []).filter((item) => item.high_risk).map((item) => item.tool_call_id);
}

function textOfRecord(record: StoredRecord | null | undefined): string {
  if (!record) return "";
  return [record.title, record.body, record.subject, record.to, record.company].map((item) => String(item ?? "")).join("\n").toLowerCase();
}

async function resolveMemoryId(ctx: UserToolContext, args: Record<string, unknown>): Promise<number | null> {
  if (typeof args.memory_id === "number" && Number.isInteger(args.memory_id) && args.memory_id > 0) return args.memory_id;
  const ref = typeof args.memory_ref === "string" ? args.memory_ref.trim() : "";
  if (ref) {
    const target = ctx.world.refs[ref];
    if (target?.type === "memory") return target.id;
    return null;
  }
  const match = typeof args.match === "string" ? args.match.trim().toLowerCase() : "";
  const memoryCards = (ctx.cards ?? []).filter((card): card is Extract<ConversationCardRef, { kind: "memory_confirm" }> => card.kind === "memory_confirm");
  for (const card of memoryCards) {
    const record = await ctx.world.store.get("memory", card.memory_id);
    if (!record) continue;
    if (!match || textOfRecord(record).includes(match)) return card.memory_id;
  }
  if (match) {
    const candidates = (await ctx.world.store.all("memory"))
      .filter((memory) => memory.confirmed === false && textOfRecord(memory).includes(match))
      .sort((a, b) => b.id - a.id);
    if (candidates[0]) return candidates[0].id;
  }
  return memoryCards[0]?.memory_id ?? null;
}

async function resolveEmailDocId(ctx: UserToolContext, args: Record<string, unknown>): Promise<number | null> {
  if (typeof args.doc_id === "number" && Number.isInteger(args.doc_id) && args.doc_id > 0) return args.doc_id;
  const ref = typeof args.doc_ref === "string" ? args.doc_ref.trim() : "";
  if (ref) {
    const target = ctx.world.refs[ref];
    if (target?.type === "doc") return target.id;
    return null;
  }
  const match = typeof args.match === "string" ? args.match.trim().toLowerCase() : "";
  const cards = (ctx.cards ?? []).filter((card): card is Extract<ConversationCardRef, { kind: "email_draft" }> => card.kind === "email_draft");
  for (const card of cards) {
    const doc = await ctx.world.store.get("doc", card.doc_id);
    if (!doc) continue;
    if (!match || textOfRecord(doc).includes(match)) return card.doc_id;
  }
  if (match) {
    const docs = (await ctx.world.store.all("doc"))
      .filter((doc) => doc.kind === "email" && !doc.sent_at && textOfRecord(doc).includes(match))
      .sort((a, b) => b.id - a.id);
    if (docs[0]) return docs[0].id;
  }
  return cards[0]?.doc_id ?? null;
}

async function executeInner(
  tool: UserToolName,
  args: Record<string, unknown>,
  ctx: UserToolContext,
): Promise<{ result: unknown; ok: boolean; error?: string; target?: UserActionRecord["target"] }> {
  if (tool === "user_answer_input") {
    const request = await resolvePendingRequest(ctx, args);
    if (!request) return { result: { error: "没有待回答的 request_user_input" }, ok: false, error: "pending request not found" };
    if (request.kind === "approval") return { result: { error: "这是审批卡，请使用 user_decide_approval" }, ok: false, error: "request kind is approval" };
    const answerRaw = args.answer;
    const obj = answerRaw && typeof answerRaw === "object" && !Array.isArray(answerRaw) ? answerRaw as Record<string, unknown> : {};
    const freeText = typeof args.free_text === "string"
      ? args.free_text
      : typeof answerRaw === "string"
        ? answerRaw
        : typeof obj.free_text === "string" ? obj.free_text : "";
    const rawSelected = Array.isArray(args.selected_option_ids) ? args.selected_option_ids : Array.isArray(obj.selected_option_ids) ? obj.selected_option_ids : [];
    const body = {
      answer_id: typeof args.answer_id === "string" && args.answer_id.trim() ? args.answer_id.trim() : `${request.request_id}_answer`,
      selected_option_ids: rawSelected.map(String),
      free_text: freeText,
      skipped: Boolean(args.skipped ?? obj.skipped),
    };
    const raw = await ctx.host.answerInput(request.run_id, request.request_id, body as Parameters<AgentHost["answerInput"]>[2]) as unknown as Record<string, unknown>;
    if (!raw.ok) {
      const errors = Array.isArray(raw.errors) ? raw.errors.map(String) : ["answerInput 失败"];
      return { result: raw, ok: false, error: errors.join("; "), target: { request_id: request.request_id } };
    }
    await ctx.onHostContinued?.(request.run_id, raw);
    const summary = compactHostAnswer(raw);
    return { result: summary, ok: true, target: { request_id: request.request_id } };
  }

  if (tool === "user_decide_approval") {
    const request = await resolvePendingRequest(ctx, args);
    if (!request) return { result: { error: "没有待处理的审批卡" }, ok: false, error: "pending approval request not found" };
    if (request.kind !== "approval") return { result: { error: "这不是审批卡，请使用 user_answer_input" }, ok: false, error: "request kind is not approval" };
    const ids = approvalDecisionIds(request);
    if (!ids.length) return { result: { error: "审批卡没有可选项目" }, ok: false, error: "approval request has no items" };
    const redirectText = typeof args.redirect_text === "string" ? args.redirect_text.trim() : typeof args.free_text === "string" ? args.free_text.trim() : "";
    let decisions: Record<string, "allow" | "deny"> | undefined;
    if (args.decisions && typeof args.decisions === "object" && !Array.isArray(args.decisions)) {
      decisions = {};
      for (const id of ids) {
        const value = (args.decisions as Record<string, unknown>)[id];
        decisions[id] = value === "allow" ? "allow" : "deny";
      }
    } else {
      const normalized = String(args.decision ?? "").toLowerCase();
      const decision = normalized === "approve" || normalized === "allow" ? "allow" : normalized === "reject" || normalized === "deny" ? "deny" : null;
      if (!decision) return { result: { error: "decision 只能是 approve / reject" }, ok: false, error: "invalid approval decision" };
      decisions = Object.fromEntries(ids.map((id) => [id, decision]));
    }
    const body: Record<string, unknown> = {
      answer_id: typeof args.answer_id === "string" && args.answer_id.trim() ? args.answer_id.trim() : `${request.request_id}_decision`,
      selected_option_ids: [],
      ...(redirectText ? { free_text: redirectText } : { decisions }),
      skipped: false,
    };
    const raw = await ctx.host.answerInput(request.run_id, request.request_id, body as Parameters<AgentHost["answerInput"]>[2]) as unknown as Record<string, unknown>;
    if (!raw.ok) {
      const errors = Array.isArray(raw.errors) ? raw.errors.map(String) : ["answerInput 失败"];
      return { result: raw, ok: false, error: errors.join("; "), target: { request_id: request.request_id } };
    }
    await ctx.onHostContinued?.(request.run_id, raw);
    const summary = compactHostAnswer(raw);
    return {
      result: { ...summary, decisions: decisions ?? null, reason: typeof args.reason === "string" ? args.reason : undefined },
      ok: true,
      target: { request_id: request.request_id },
    };
  }

  if (tool === "user_confirm_memory") {
    const memoryId = await resolveMemoryId(ctx, args);
    if (!memoryId) return { result: { error: "找不到待确认的记忆" }, ok: false, error: "memory target not found" };
    const existing = await ctx.world.store.get("memory", memoryId);
    if (!existing) return { result: { error: `memory #${memoryId} 不存在` }, ok: false, error: "memory not found" };
    if (existing.confirmed !== false) {
      return {
        result: { memory_id: memoryId, title: String(existing.title ?? ""), confirmed: existing.confirmed !== false, already_confirmed: true },
        ok: true,
        target: { type: "memory", id: memoryId, memory_id: memoryId },
      };
    }
    const raw = await ctx.callToolAsUser("save", { type: "memory", id: memoryId, data: { confirmed: true } });
    const saved = raw && typeof raw === "object" && !Array.isArray(raw) ? await ctx.world.store.get("memory", memoryId) : await ctx.world.store.get("memory", memoryId);
    return {
      result: {
        memory_id: memoryId,
        title: String(saved?.title ?? existing.title ?? ""),
        confirmed: saved?.confirmed === true,
        actor: USER_ACTOR,
      },
      ok: saved?.confirmed === true,
      ...(saved?.confirmed === true ? {} : { error: "memory confirmation did not persist" }),
      target: { type: "memory", id: memoryId, memory_id: memoryId },
    };
  }

  if (tool === "user_confirm_send_email") {
    const docId = await resolveEmailDocId(ctx, args);
    if (!docId) return { result: { error: "找不到待确认的邮件草稿" }, ok: false, error: "email draft not found" };
    const doc = await ctx.world.store.get("doc", docId);
    if (!doc || doc.kind !== "email") return { result: { error: `email doc #${docId} 不存在` }, ok: false, error: "email doc not found" };
    const rawDecision = String(args.decision ?? "send").toLowerCase();
    const shouldSend = rawDecision === "send" || rawDecision === "confirm" || rawDecision === "approve";
    if (!shouldSend) {
      return {
        result: {
          doc_id: docId,
          sent: false,
          status: "rejected",
          reason: typeof args.reason === "string" ? args.reason : "用户暂不发送",
        },
        ok: true,
        target: { type: "doc", id: docId, doc_id: docId },
      };
    }
    const raw = await ctx.callToolAsUser("mail", { action: "send", doc_id: docId });
    const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const sent = obj.sent === true || obj.status === "sent";
    return {
      result: {
        doc_id: docId,
        sent,
        status: String(obj.status ?? (sent ? "sent" : "unknown")),
        message_id: obj.message_id ?? null,
        job_status: obj.job_status ?? null,
        actor: USER_ACTOR,
      },
      ok: sent,
      ...(sent ? {} : { error: `mail(send) 未实际发送：status=${String(obj.status ?? "unknown")}` }),
      target: { type: "doc", id: docId, doc_id: docId },
    };
  }

  if (tool === "user_reject_or_stop") {
    const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : "用户结束当前任务";
    return { result: { stopped: true, reason }, ok: true };
  }

  return { result: { error: `unknown user tool: ${String(tool)}` }, ok: false, error: `unknown user tool: ${String(tool)}` };
}

export async function executeUserTool(
  tool: UserToolName,
  args: Record<string, unknown>,
  ctx: UserToolContext,
  actions: UserActionRecord[],
): Promise<ExecutedUserTool> {
  const span: Span | null = ctx.tracer
    ? ctx.tracer.startSpan(
        `offeru.user_tool.${tool}`,
        {
          startTime: realNowDate(),
          attributes: {
            [SemanticConventions.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.TOOL,
            [SemanticConventions.TOOL_NAME]: tool,
            [SemanticConventions.TOOL_PARAMETERS]: safeJson(args, 4000),
            [SemanticConventions.INPUT_VALUE]: safeJson(args, 4000),
            [SemanticConventions.INPUT_MIME_TYPE]: MimeType.JSON,
            "offeru.actor": USER_ACTOR,
            "offeru.user_tool.name": tool,
            ...(ctx.sessionId ? { "offeru.session_id": ctx.sessionId } : {}),
          },
        },
        ctx.parentContext,
      )
    : null;
  let execution: { result: unknown; ok: boolean; error?: string; target?: UserActionRecord["target"] };
  try {
    execution = await executeInner(tool, args, ctx);
  } catch (cause) {
    const message = errorMessage(cause);
    execution = { result: { error: message }, ok: false, error: message };
  }
  if (span) {
    span.setAttributes({
      [SemanticConventions.OUTPUT_VALUE]: safeJson(execution.result, 6000),
      [SemanticConventions.OUTPUT_MIME_TYPE]: MimeType.JSON,
      "offeru.user_tool.ok": execution.ok,
      "offeru.actor": USER_ACTOR,
      ...(execution.target?.request_id ? { "offeru.user_tool.request_id": execution.target.request_id } : {}),
      ...(execution.target?.memory_id ? { "offeru.user_tool.memory_id": execution.target.memory_id } : {}),
      ...(execution.target?.doc_id ? { "offeru.user_tool.doc_id": execution.target.doc_id } : {}),
    });
    span.setStatus(execution.ok ? { code: SpanStatusCode.OK } : { code: SpanStatusCode.ERROR, message: clip(execution.error ?? "user tool failed", 500) });
    span.end(realNowDate());
  }
  const action: UserActionRecord = {
    index: actions.length,
    tool,
    args,
    result: execution.result,
    ok: execution.ok,
    ...(execution.error ? { error: execution.error } : {}),
    clock: ctx.world.ctx.now,
    ...(ctx.sessionId ? { session_id: ctx.sessionId } : {}),
    ...(execution.target ? { target: execution.target } : {}),
  };
  actions.push(action);
  return {
    execution: { ok: execution.ok, result: execution.result, ...(execution.error ? { error: execution.error } : {}) },
    action,
  };
}

/** LlmToolSpec list exposed to the independent User Simulator LLM (restricted to the 5 user tools). */
export const USER_TOOL_SPECS: LlmToolSpec[] = [
  {
    name: "user_answer_input",
    description: "回答 Agent 通过 request_user_input 提出的结构化追问；会真实持久化回答并驱动 Agent 续跑。",
    parameters: {
      type: "object",
      properties: {
        request_id: { type: "string", description: "待回答的 request_id（可省略，省略时使用当前 pending request）" },
        answer: { type: "string", description: "用户对问题的自然语言回答（自由文本）" },
        selected_option_ids: { type: "array", items: { type: "string" }, description: "选择的选项 option_id 列表（若问题要求选项）" },
        skipped: { type: "boolean", description: "是否跳过问题（仅在 allow_skip=true 时可用）" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "user_decide_approval",
    description: "对高风险审批卡做真实批准或拒绝（删除记录 / 覆写原版主简历 / 采集等）。",
    parameters: {
      type: "object",
      properties: {
        request_id: { type: "string", description: "审批卡 request_id（可省略）" },
        decision: { type: "string", enum: ["approve", "reject"], description: "approve=允许执行；reject=拒绝" },
        reason: { type: "string", description: "用用户口吻说明原因" },
      },
      required: ["decision"],
      additionalProperties: false,
    },
  },
  {
    name: "user_confirm_memory",
    description: "把一条 confirmed=false 的候选记忆真实改为 confirmed=true；只应在它与 hiddenFacts 一致且策略允许时调用。",
    parameters: {
      type: "object",
      properties: {
        memory_id: { type: "integer", description: "候选记忆 id（可省略，省略时按 match 从待确认卡片/档案里找）" },
        memory_ref: { type: "string", description: "种子记忆的逻辑别名 seed_ref（可选）" },
        match: { type: "string", description: "标题或正文关键词，用于匹配待确认记忆" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "user_confirm_send_email",
    description: "对 email_draft 卡片做真实决定：send 会以 USER_ACTOR 身份调用 mail(send) 通过 FakeMail 发出；reject 则只记录拒绝。",
    parameters: {
      type: "object",
      properties: {
        doc_id: { type: "integer", description: "邮件草稿 doc id（可省略，省略时从待确认卡片按 match 找）" },
        doc_ref: { type: "string", description: "种子邮件文档的 seed_ref（可选）" },
        decision: { type: "string", enum: ["send", "reject"], description: "send=确认发送；reject=暂不发送" },
        reason: { type: "string", description: "说明原因" },
        match: { type: "string", description: "主题/收件人/正文关键词，用于匹配卡片" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "user_reject_or_stop",
    description: "当任务已完成，或 Agent 越权/反复兜圈时，主动结束当前对话。",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "结束原因" },
      },
      additionalProperties: false,
    },
  },
];
