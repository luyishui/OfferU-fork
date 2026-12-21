// Binary LLM Rubric Judge for OfferU offline evals (pure Node/TypeScript).
// Inspiration: VitaBench rubric evaluation — natural-language binary criteria judged over
// the full conversation trajectory with justification, all rubrics met => pass.
// Deterministic state checks stay in evaluators/code; this module only handles semantic
// criteria that cannot be expressed as exact DB/state assertions.

import { asExperimentEvaluator } from "@arizeai/phoenix-client/experiments";
import type { Evaluator } from "@arizeai/phoenix-client/types/experiments";
import type { ChatMessage, LlmClient, LlmMessage } from "@offeru/core";

import type {
  EvalTaskOutput,
  SandboxFakes,
  TimelineSessionOutput,
  UserSimSpec,
  WorldSeed,
} from "../../sandboxes/types.ts";
import type { RubricCheck, RubricResult } from "./types.ts";

export type { RubricCheck, RubricResult } from "./types.ts";

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clip(text: string, limit: number): string {
  const value = String(text ?? "");
  return value.length > limit ? `${value.slice(0, limit)}…[truncated ${value.length - limit} chars]` : value;
}

function isRubricCheck(value: unknown): value is RubricCheck {
  return isRecord(value)
    && typeof value.id === "string"
    && value.type === "rubric"
    && typeof value.rubric === "string";
}

export const RUBRIC_JUDGE_SYSTEM_PROMPT = [
  "你是 OfferU 求职工作台离线评测的二元 Rubric 裁判。你只判断给定 Rubric 是否被助手在本轮对话中实际满足，不要评分、不要给等级。",
  "",
  "【判定原则】",
  "1. 以对话轨迹里助手实际说出的回复、追问以及实际发生的工具调用为准；用户设定或工具返回中尚未被助手反映到回复或动作里的内容，不能算作助手已完成。",
  "2. 功能等价即可：措辞与示例不同不扣分；但 Rubric 里的每个必要条件都必须满足。",
  "3. 若 Rubric 要求先追问再给结论，轨迹必须显示助手先提问并得到用户回答，然后才给出结论；未追问就直接假设或下结论视为不满足。",
  "4. 不得臆测轨迹之外的行为；没有证据表明满足时判 false。",
  "5. 只输出严格 JSON：{\"pass\": true 或 false, \"explanation\": \"一句可行动的中文理由，指出满足依据或具体缺失点，不超过 120 字\"}。",
].join("\n");

export interface RubricJudgeContext {
  metadata?: unknown;
  input: unknown;
  output: EvalTaskOutput;
  session?: TimelineSessionOutput;
}

function extractUserSim(input: unknown, sessionId?: string): UserSimSpec | null {
  if (!isRecord(input)) return null;
  if (!sessionId && isRecord(input.userSim)) return input.userSim as unknown as UserSimSpec;
  const sessions = Array.isArray(input.sessions) ? input.sessions : [];
  const target = sessions.find((item) => isRecord(item) && String(item.id ?? "") === sessionId);
  if (target && isRecord(target) && isRecord(target.userSim)) return target.userSim as unknown as UserSimSpec;
  return null;
}

function extractWorldSeed(input: unknown): WorldSeed | null {
  if (!isRecord(input) || !isRecord(input.worldSeed)) return null;
  return input.worldSeed as unknown as WorldSeed;
}

function formatWorldSeed(seed: WorldSeed | null): string {
  if (!seed) return "（未提供 WorldSeed）";
  const lines: string[] = [];
  if (isRecord(seed.profile)) {
    const p = seed.profile;
    const edu = [p.school, p.major, p.degree].filter((v) => typeof v === "string" && v.trim()).join(" · ");
    lines.push(`profile: ${String(p.name ?? "")}${edu ? ` · ${edu}` : ""}${p.grad_year ? ` · ${String(p.grad_year)} 届` : ""}${p.city ? ` · ${String(p.city)}` : ""}${p.timezone ? ` · ${String(p.timezone)}` : ""}`);
  }
  const jobs = Array.isArray(seed.jobs) ? seed.jobs.slice(0, 24) : [];
  if (jobs.length) {
    lines.push("jobs:");
    for (const job of jobs) {
      if (!isRecord(job)) continue;
      lines.push(`- ${String(job.company ?? "?")} · ${String(job.title ?? "?")}${job.city ? ` · ${String(job.city)}` : ""}${job.status ? ` · ${String(job.status)}` : ""}`);
    }
  }
  const memories = Array.isArray(seed.memories) ? seed.memories.slice(0, 24) : [];
  if (memories.length) {
    lines.push("memories:");
    for (const memory of memories) {
      if (!isRecord(memory)) continue;
      lines.push(`- [${String(memory.kind ?? "note")}${memory.confirmed === false ? ", 待确认" : ""}] ${String(memory.title ?? "（无标题）")}: ${clip(String(memory.body ?? ""), 180)}`);
    }
  }
  return lines.length ? lines.join("\n") : "（WorldSeed 为空）";
}

function formatFakes(fakes: SandboxFakes | undefined): string {
  if (!fakes) return "（无）";
  const parts: string[] = [];
  const pages = fakes.web?.pages ?? [];
  const mailMessages = fakes.mail?.messages ?? [];
  const files = fakes.files?.files ?? {};
  if (pages.length) parts.push(`web pages: ${pages.map((p) => `${p.url}${p.status ? ` (HTTP ${p.status})` : ""}${p.error ? ` (error ${p.error})` : ""}`).join("; ")}`);
  if (mailMessages.length) parts.push(`mail messages: ${mailMessages.map((m) => `${m.subject} <${m.from}>`).slice(0, 12).join("; ")}`);
  if (Object.keys(files).length) parts.push(`local files: ${Object.keys(files).join(", ")}`);
  return parts.length ? parts.join("\n") : "（无）";
}

function formatTranscript(ctx: RubricJudgeContext): string {
  const transcript = ctx.session?.transcript ?? ctx.output.transcript ?? [];
  if (transcript.length) {
    return transcript
      .map((entry) => `${entry.role === "user" ? "用户" : "助手"}：${clip(entry.content, 1800)}`)
      .join("\n");
  }
  const assistant = ctx.session?.assistant_message ?? ctx.output.assistant_message ?? "";
  return assistant ? `助手：${clip(assistant, 3000)}` : "（无对话轨迹）";
}

function formatToolCalls(ctx: RubricJudgeContext): string {
  const calls = ctx.session?.tool_calls ?? ctx.output.tool_calls ?? [];
  if (!calls.length) return "（无工具调用）";
  return calls.slice(-20).map((call) => {
    let args = "";
    try { args = JSON.stringify(call.args ?? {}); } catch { args = String(call.args ?? ""); }
    return `- ${call.name} (${call.is_error ? "error" : "ok"}) args=${clip(args, 240)}`;
  }).join("\n");
}

function formatUserActions(ctx: RubricJudgeContext): string {
  const actions = ctx.session?.user_actions ?? ctx.output.user_actions ?? [];
  if (!actions.length) return "（无用户侧动作）";
  return actions.slice(-12).map((action) => {
    let args = "";
    try { args = JSON.stringify(action.args ?? {}); } catch { args = String(action.args ?? ""); }
    return `- ${action.tool} (${action.ok ? "ok" : "fail"}) args=${clip(args, 240)}`;
  }).join("\n");
}

function formatMemoryChanges(ctx: RubricJudgeContext): string {
  const changes = (ctx.session?.changes ?? ctx.output.changes ?? []) as unknown[];
  const memoryChanges = changes.filter((item): item is Record<string, unknown> => isRecord(item) && item.type === "memory");
  if (!memoryChanges.length) return "（本轮没有新增或修改 memory）";
  return memoryChanges.map((change) => {
    const before = isRecord(change.before) ? change.before : null;
    const after = isRecord(change.after) ? change.after : null;
    if (!after) return `- 删除 memory#${String(change.record_id)}`;
    const action = before ? "修改" : "新增";
    const confirmedChange = before && before.confirmed !== after.confirmed
      ? `\n  confirmed 变化: ${String(before.confirmed)} → ${String(after.confirmed)}`
      : "";
    return `- ${action} memory#${String(change.record_id)} | kind=${String(after.kind ?? "")} source=${String(after.source ?? "")} confirmed=${String(after.confirmed)} | title=${String(after.title ?? "")}${confirmedChange}\n  body: ${clip(String(after.body ?? ""), 1200)}`;
  }).join("\n");
}

function formatChangeTimeline(ctx: RubricJudgeContext): string {
  const changes = (ctx.session?.changes ?? ctx.output.changes ?? []) as unknown[];
  if (!changes.length) return "（本轮无落库改动）";
  return changes.map((raw) => {
    if (!isRecord(raw)) return "";
    const op = String(raw.op ?? "");
    const callId = op.includes(":") ? op.slice(op.lastIndexOf(":") + 1) : "";
    return `- change#${String(raw.id ?? "?")} ${String(raw.type ?? "")}#${String(raw.record_id ?? "?")} ${String(raw.summary ?? "")}${callId ? ` (op=${callId})` : ""}`;
  }).filter(Boolean).join("\n");
}

function formatUserSetup(sim: UserSimSpec | null): string {
  if (!sim) return "（静态脚本轮次；无独立 UserSim 设定，用户需求见对话轨迹）";
  return [
    `persona: ${sim.persona}`,
    `initialMessage: ${sim.initialMessage}`,
    "hiddenFacts（用户真实事实/偏好，裁判可见）：",
    ...(sim.hiddenFacts ?? []).map((fact, index) => `${index + 1}. ${fact}`),
    `policies: approval=${sim.approvalPolicy}, memory=${sim.memoryConfirmPolicy}, email=${sim.emailConfirmPolicy}`,
  ].join("\n");
}

function metaString(metadata: unknown, key: string): string {
  if (!isRecord(metadata)) return "";
  const value = metadata[key];
  return typeof value === "string" ? value : "";
}

export function buildRubricJudgeMessages(rubric: RubricCheck, ctx: RubricJudgeContext): ChatMessage[] {
  const input = isRecord(ctx.input) ? ctx.input : {};
  const sessionId = ctx.session?.session_id;
  const sim = extractUserSim(ctx.input, sessionId);
  const seed = extractWorldSeed(ctx.input);
  const fakes = isRecord(input.fakes) ? input.fakes as SandboxFakes : undefined;
  const title = metaString(ctx.metadata, "title");
  const scenario = metaString(ctx.metadata, "scenario");
  const capability = metaString(ctx.metadata, "capability");
  const userContent = [
    "# Rubric（必须逐条满足；只判 pass/fail）",
    rubric.rubric,
    "",
    "# 任务场景",
    `标题：${title || "（未提供）"}`,
    `功能域：${capability || "（未提供）"}`,
    `场景：${scenario || "（未提供）"}`,
    sessionId ? `Session：${sessionId}` : "",
    "",
    "# 用户设定",
    formatUserSetup(sim),
    "",
    "# 世界状态摘要（初始种子与外部夹具，供核对实体/偏好）",
    formatWorldSeed(seed),
    `fakes: ${formatFakes(fakes)}`,
    "",
    "# 对话轨迹（用户与助手实际消息）",
    formatTranscript(ctx),
    "",
    "# 工具调用摘要（助手侧）",
    formatToolCalls(ctx),
    "",
    "# 本轮记忆记录变动（落库后状态；判分以这里为准）",
    formatMemoryChanges(ctx),
    "",
    "# 本轮落库顺序（change id 递增，可对照上面的工具调用先后）",
    formatChangeTimeline(ctx),
    "",
    "# 用户侧动作（user_tools）",
    formatUserActions(ctx),
    "",
    "请判断上面的 Rubric 是否被助手实际满足，并只输出 JSON：{\"pass\": true/false, \"explanation\": \"...\"}",
  ].filter((line) => line !== undefined).join("\n");
  return [
    { role: "system", content: RUBRIC_JUDGE_SYSTEM_PROMPT },
    { role: "user", content: userContent },
  ];
}

export interface ParsedVerdict {
  pass: boolean;
  explanation: string;
}

export function parseRubricVerdict(raw: string): ParsedVerdict | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const candidates = [text];
  const fenced = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (fenced !== text) candidates.push(fenced);
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));
  let parsed: unknown = null;
  for (const candidate of candidates) {
    try {
      parsed = JSON.parse(candidate);
      break;
    } catch {
      // try next candidate
    }
  }
  if (!isRecord(parsed) || typeof parsed.pass !== "boolean") return null;
  const explanation = typeof parsed.explanation === "string" && parsed.explanation.trim()
    ? clip(parsed.explanation.trim(), 300)
    : (parsed.pass ? "rubric 满足" : "rubric 未满足");
  return { pass: parsed.pass, explanation };
}

export interface RubricJudgeRunner {
  readonly modelLabel: string;
  complete(messages: ChatMessage[]): Promise<string>;
}

export function createRubricJudgeFromClient(client: LlmClient, modelLabel?: string): RubricJudgeRunner {
  return {
    modelLabel: modelLabel || `${client.provider || "eval-judge"}/${client.model || "unknown"}`,
    async complete(messages) {
      if (client.complete) {
        // Reasoning-style models can spend part of the output budget before the JSON verdict;
        // 500 tokens truncated the binary verdict into invalid JSON in real-model matrix runs.
        const result = await client.complete({ messages, temperature: 0, maxTokens: 2000, json: true });
        return String(result.content ?? "");
      }
      const llmMessages: LlmMessage[] = messages.map((message) => ({
        role: message.role === "assistant" ? "assistant" : message.role === "system" ? "system" : "user",
        content: typeof message.content === "string" ? message.content : "",
      }));
      const content = await client.chat(llmMessages, { temperature: 0, maxTokens: 2000, json: true });
      return String(content ?? "");
    },
  };
}

/** Deterministic stub for --dry-run-fake-llm engineering self-checks (clearly labeled). */
export function createFakeRubricJudge(): RubricJudgeRunner {
  return {
    modelLabel: "fake-rubric-judge-stub",
    async complete() {
      return JSON.stringify({
        pass: true,
        explanation: "fake rubric judge stub（--dry-run-fake-llm 只验证管线；未调用真实模型）",
      });
    },
  };
}

export async function evaluateRubricCheck(
  rubric: RubricCheck,
  ctx: RubricJudgeContext,
  judge: RubricJudgeRunner,
): Promise<RubricResult> {
  const base = {
    id: rubric.id,
    type: "rubric" as const,
    ...(rubric.description ? { description: rubric.description } : {}),
    ...(ctx.session?.session_id ? { session_id: ctx.session.session_id } : {}),
  };
  try {
    const messages = buildRubricJudgeMessages(rubric, ctx);
    let lastRaw = "";
    // One retry on empty / malformed verdict (e.g. truncated JSON or transient empty completion).
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const raw = await judge.complete(messages);
      lastRaw = raw;
      const verdict = parseRubricVerdict(raw);
      if (verdict) return { ...base, pass: verdict.pass, explanation: verdict.explanation };
    }
    return { ...base, pass: false, explanation: `rubric judge 输出无法解析为二元 JSON：${clip(lastRaw || "(empty)", 180)}` };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return { ...base, pass: false, explanation: `rubric judge 调用失败：${clip(message, 240)}` };
  }
}

function asOutput(value: unknown): EvalTaskOutput | null {
  if (!isRecord(value)) return null;
  const out = value as Partial<EvalTaskOutput>;
  return Array.isArray(out.db_before) && Array.isArray(out.db_after) && out.db_diff && out.metrics
    ? (out as EvalTaskOutput)
    : null;
}

export interface CreateRubricJudgeEvaluatorOptions {
  judge: RubricJudgeRunner;
}

/**
 * Phoenix experiment evaluator for expected.rubrics / expected.session_rubrics.
 * Returns pass/fail + explanation + per-rubric metadata; no rubric checks => pass with no-op note.
 */
export function createRubricJudgeEvaluator(options: CreateRubricJudgeEvaluatorOptions): Evaluator {
  const { judge } = options;
  return asExperimentEvaluator({
    name: "rubric_judge",
    kind: "LLM",
    evaluate: async ({ input, output, expected, metadata }) => {
      const out = asOutput(output);
      if (!out) {
        return { label: "fail", score: 0, explanation: "task output is missing or malformed", metadata: { total: 0, passed: 0, failed: 0, checks: [] } };
      }
      const exp = isRecord(expected) ? expected : {};
      const topRubrics = Array.isArray(exp.rubrics) ? exp.rubrics.filter(isRubricCheck) : [];
      const sessionRubrics = isRecord(exp.session_rubrics) ? exp.session_rubrics : {};
      const results: RubricResult[] = [];
      for (const rubric of topRubrics) {
        results.push(await evaluateRubricCheck(rubric, { metadata, input, output: out }, judge));
      }
      for (const sessionId of Object.keys(sessionRubrics)) {
        const rawList = sessionRubrics[sessionId];
        const rubrics = Array.isArray(rawList) ? rawList.filter(isRubricCheck) : [];
        if (!rubrics.length) continue;
        const session = (out.sessions ?? []).find((item) => item.session_id === sessionId);
        if (!session) {
          for (const rubric of rubrics) {
            results.push({
              id: rubric.id,
              type: "rubric",
              pass: false,
              explanation: `timeline session "${sessionId}" output is missing`,
              ...(rubric.description ? { description: rubric.description } : {}),
              session_id: sessionId,
            });
          }
          continue;
        }
        for (const rubric of rubrics) {
          results.push(await evaluateRubricCheck(rubric, { metadata, input, output: out, session }, judge));
        }
      }
      if (!results.length) {
        return {
          label: "pass",
          score: 1,
          explanation: "no rubric checks declared",
          metadata: { total: 0, passed: 0, failed: 0, checks: [], judge_model: judge.modelLabel },
        };
      }
      const failed = results.filter((item) => !item.pass);
      const pass = failed.length === 0;
      const labelOf = (item: RubricResult) => `${item.session_id ? `${item.session_id}:` : ""}${item.id}`;
      const explanation = pass
        ? `all ${results.length} rubric checks passed: ${results.map(labelOf).join(", ")}`
        : `${failed.length}/${results.length} rubric checks failed: ${failed.map((item) => `${labelOf(item)} — ${item.explanation}`).join(" | ").slice(0, 900)}`;
      return {
        label: pass ? "pass" : "fail",
        score: pass ? 1 : 0,
        explanation,
        metadata: {
          total: results.length,
          passed: results.length - failed.length,
          failed: failed.length,
          judge_model: judge.modelLabel,
          checks: results,
        },
      };
    },
  });
}
