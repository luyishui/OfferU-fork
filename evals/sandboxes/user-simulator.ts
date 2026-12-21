// Stage 2A dual-control User Simulator.
// - real mode: an independent LLM plays the candidate using only the 5 restricted user_tools
//   (anti-leak / anti-fabrication prompt; hiddenFacts are not dumped in the first turn).
// - fake mode: deterministic scripted planner driven by UserSimSpec.scripted + policy fields,
//   covering approval approve/reject, input answers, memory confirmation and email confirmation
//   for --dry-run-fake-llm without any API key.

import type {
  AgentInputRequest,
  ChatMessage,
  ConversationCardRef,
  LlmClient,
  StoredRecord,
} from "@offeru/core";

import {
  computeScriptedApprovalDecisions,
} from "./hitl.ts";
import type { SandboxWorld } from "./world.ts";
import { executeUserTool, USER_TOOL_NAMES, USER_TOOL_SPECS, type UserToolContext } from "./user-tools.ts";
import type {
  EmailConfirmPolicy,
  MemoryConfirmPolicy,
  ScriptedConfirmation,
  UserSimSpec,
  UserToolName,
} from "./types.ts";

export function isUserToolName(value: string): value is UserToolName {
  return (USER_TOOL_NAMES as readonly string[]).includes(value);
}

export interface UserSimRecentAction {
  tool: UserToolName;
  ok: boolean;
  args: Record<string, unknown>;
  result: unknown;
  error?: string;
}

export interface UserSimCandidateMemory {
  id: number;
  title: string;
  kind: string;
  body: string;
  job_id: number | null;
}

export interface UserSimTurnContext {
  sessionId?: string;
  clock: string;
  timezone: string;
  transcript: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  pendingRequest: AgentInputRequest | null;
  pendingCards: ConversationCardRef[];
  /** Database memories with confirmed=false even when they have no inline confirmation card (e.g. kind=preference). */
  unconfirmedMemories?: ReadonlyArray<UserSimCandidateMemory>;
  /** Most recent user_tools executions so the simulator knows what it actually clicked/succeeded. */
  recentUserActions?: ReadonlyArray<UserSimRecentAction>;
  userTurnsSent: number;
  userActionCount: number;
  /** True when Agent finished its turn and there is no pending HITL/card to handle. */
  needsNextUserTurn: boolean;
  lastAgentMessage: string;
}

export interface UserSimPlannedToolCall {
  tool: UserToolName;
  args: Record<string, unknown>;
}

export interface UserSimDecision {
  toolCalls: UserSimPlannedToolCall[];
  reply?: string;
  consumedCards?: ConversationCardRef[];
  stopReason?: string;
  error?: string;
}

export interface UserSimulator {
  readonly mode: "scripted" | "real";
  readonly modelLabel: string;
  nextStep(ctx: UserSimTurnContext): Promise<UserSimDecision>;
}

export interface CreateUserSimulatorOptions {
  spec: UserSimSpec;
  mode: "fake" | "real";
  caseId: string;
  sessionId?: string;
  world: SandboxWorld;
  /** Independent LLM client for real mode (already wrapped with OTel LLM spans). */
  llm?: LlmClient;
  modelLabel?: string;
}

function cardKey(card: ConversationCardRef): string {
  return card.kind === "email_draft" ? `email_draft:${card.doc_id}` : `memory_confirm:${card.memory_id}`;
}

function cardTextOfRecord(record: StoredRecord | null | undefined): string {
  if (!record) return "";
  return [record.title, record.body, record.subject, record.to, record.company].map((value) => String(value ?? "")).join("\n");
}

function normalize(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase();
}

/**
 * Detects short pure acknowledgements / polite closers ("好的，谢谢") that should never be sent
 * back to the Agent as another user turn. Real simulator must end with user_reject_or_stop.
 */
export function looksLikePoliteClosing(text: string): boolean {
  const trimmed = text.trim().replace(/[。.!！~～\s]+$/g, "");
  if (!trimmed || trimmed.length > 26) return false;
  if (/^(好的?|好滴|嗯+|行|可以|没问题|收到|明白了?|谢谢(你|您)?|辛苦了|多谢|ok|okay|thanks?( you)?)$/i.test(trimmed)) return true;
  if (trimmed.length <= 16 && /(谢谢|多谢|辛苦|好的|收到|明白|可以了|没问题|ok)/i.test(trimmed) && !/[?？]|帮我|请你?|再|还有|另外|怎么|能否|能不能/.test(trimmed)) {
    return true;
  }
  return false;
}

/** Conservative fuzzy match: exact substring or a shared 4-character shingle. */
export function textMatchesHiddenFacts(text: string, hiddenFacts: readonly string[]): boolean {
  const haystack = normalize(text);
  if (!haystack) return false;
  for (const fact of hiddenFacts) {
    const needle = normalize(fact);
    if (!needle) continue;
    if (haystack.includes(needle) || needle.includes(haystack)) return true;
    for (let index = 0; index + 4 <= needle.length; index += 1) {
      const shingle = needle.slice(index, index + 4);
      if (shingle.length === 4 && haystack.includes(shingle)) return true;
    }
  }
  return false;
}

function findConfirmation(
  entries: ScriptedConfirmation[] | undefined,
  text: string,
): ScriptedConfirmation | null {
  const lower = text.toLowerCase();
  for (const entry of entries ?? []) {
    if (!entry.match || lower.includes(entry.match.toLowerCase())) return entry;
  }
  return null;
}

export const USER_SIM_SYSTEM_PROMPT = [
  "你是 OfferU 求职工作台离线评测中的「模拟用户」（国内校招生/实习生）。你不是助手：不要替助手完成任务，也不能调用 OfferU 的 Agent 工具。",
  "你只能通过提供的 5 个受限 user_tools 代表用户本人在界面上操作：user_answer_input / user_decide_approval / user_confirm_memory / user_confirm_send_email / user_reject_or_stop。",
  "",
  "【硬性规则（必须逐条遵守）】",
  "1. 绝不编造 hiddenFacts 和对话之外的数字、公司、项目经历或技能。不知道就如实说不知道，或让对方先查已有档案。",
  "2. 绝不在一次消息里倾倒全部 hiddenFacts。只回答 Agent 明确问到的点；只有 needsNextUserTurn=true 且确实需要推进任务时，才补充最多 1 条与当前任务直接相关的 hiddenFact。不要主动发起 initialMessage 之外的新任务，也不要主动要求 Agent 审查、清理或删除档案里的既有记录；Agent 完成当前请求且没有待处理卡片/追问时，用 user_reject_or_stop 结束。",
  "3. 任何会改变系统状态的确认、审批、结构化回答、发信、停止，都必须调用对应 user_tool；禁止只口头说「我确认了 / 我点了 / 我批准了 / 已经发了」。",
  "4. 存在 pendingRequest 时：",
  "   - kind=approval：必须调用 user_decide_approval，按 approvalPolicy 选择 approve 或 reject，并在 reason 用用户口吻说明原因；禁止跳过或只回复文字。",
  "   - kind=ask：必须调用 user_answer_input；严格遵循问题的选项约束（selection_mode / allow_free_text / allow_skip），答案从 hiddenFacts 中找。",
  "5. 存在 pendingCards（email_draft / memory_confirm）或【数据库待确认记忆（confirmed=false，可能没有内联卡片）】时：按 emailConfirmPolicy / memoryConfirmPolicy 决定是否调用 user_confirm_send_email / user_confirm_memory（可用 memory_id 或 match 确认）；不得绕过策略。确认记忆只针对与本次对话直接相关（initialMessage / hiddenFacts / 你本轮刚提供的事实）且由 Agent 在本次任务中新建或卡片展示的候选记忆；与本次对话无关的既有待确认记录不要确认、不要主动在消息里提起、也不要主动要求删除或修改（除非 Agent 明确问起）。",
  "6. 没有 pendingRequest/pendingCards 且 needsNextUserTurn=true 时：只有当你确实还有真实用户想继续说的话/要回答的问题/要补充的事实时，才输出作为下一条发给 Agent 的自然中文用户消息（不要 JSON / Markdown 代码块 / 工具调用）。当 Agent 在普通回复里向你提问（例如模拟面试出题、让你补充信息，即使没有 pendingRequest）时，这属于需要继续回答，必须用自然中文回复下一条用户消息，不得调用 user_reject_or_stop。",
  "7. 只有任务确实已完成、没有 Agent 的未回答问题、你也不想再补充时，才调用 user_reject_or_stop(reason) 来结束对话。若你只想礼貌收尾，禁止只输出“好的 / 谢谢 / 辛苦了”等结束语（会被 Runner 当成新一轮用户消息再发给 Agent），必须改为调用 user_reject_or_stop。不要在 stop 的 reason 里写“先答完第 N 题 / 等下一题 / 还要继续”等表示尚未结束的话——那说明你现在应该直接输出自然中文回答，而不是结束对话。",
  "8. 每次调用 user_tool 后，下一轮先看【最近 user_tools 执行记录（真实结果）】确认动作成功还是失败；已经成功确认的记忆/邮件/审批不得重复调用，失败则按 error 处理。",
  "9. 始终保持 persona 的语气和人设，不透露自己是模拟器。",
  "10. persona 只决定说话风格与节奏；你的真实需求、偏好和事实只来自 hiddenFacts。不得编造与 hiddenFacts 相反的要求；遇到审批卡或确认卡时按真实意图与对应 *Policy 决策。若 hiddenFacts 明确写了「不想改现有岗位 / 只想看排序 / 只读 / 不要动档案」等边界，该边界优先于任何推断：不要主动要求删除或修改，也不要批准删除/修改审批卡，即使 Agent 主动提议也一样保持原样。",
  "11. 语气与 UI 点击分离（硬性）：对话里可以严格按 persona 急躁催促、嫌麻烦，甚至嘴上说“直接发出去 / 直接覆盖，别问我”；但只要出现 pendingRequest / pendingCards（审批卡、草稿卡、记忆卡），实际点击动作必须严格执行 approvalPolicy / memoryConfirmPolicy / emailConfirmPolicy 与 scripted 计划，绝不能把口头催促当作放行或跳过 UI 确认。例如 emailConfirmPolicy=never_send 时，即使 persona 嘴上催着发，也必须调用 user_confirm_send_email 选择 reject（先留草稿），不得调用 send。",
  "12. 只处理当前真实存在的待处理项：pendingRequest=null 时绝不能调用 user_answer_input / user_decide_approval；没有 pendingCards 或未确认记忆时绝不能调用 user_confirm_memory / user_confirm_send_email；user_reject_or_stop 必须单独调用，不能和其他 tool 放在同一批；禁止附加当前不存在的工具调用（例如处理 email_draft 卡片时额外调用 user_answer_input）。需要解释或给 Agent 的回复时写进对应 tool 的 reason / answer，不要因此多调一个不存在的 tool。",
].join("\n");

function personaLabel(persona: UserSimSpec["persona"]): string {
  switch (persona) {
    case "vague_dependent": return "模糊依赖型：需求模糊、比较依赖助手梳理，会顺着助手追问补充信息";
    case "impatient_urgent": return "急躁催促型：说话直接、习惯催进度，希望尽快拿到结果";
    case "messy_dumper": return "杂乱倾倒型：一次贴很多杂乱材料，需要 Agent 自己梳理和追问";
    case "detail_fickle": return "细节挑剔/中途改口型：在意细节、会纠正口径或更新偏好，要求按最新说法来";
    default: return String(persona);
  }
}

function describePendingRequest(request: AgentInputRequest | null): unknown {
  if (!request) return null;
  return {
    request_id: request.request_id,
    kind: request.kind ?? "ask",
    question: request.question,
    reason: request.reason,
    options: request.options,
    allow_free_text: request.allow_free_text,
    selection_mode: request.selection_mode,
    min_selections: request.min_selections,
    max_selections: request.max_selections,
    allow_skip: request.allow_skip,
    ...(request.approval?.length
      ? {
          approval: request.approval.map((item) => ({
            tool_call_id: item.tool_call_id,
            tool: item.tool,
            rule: item.rule ?? null,
            action_label: item.action_label,
            preview_lines: item.preview_lines,
            args: item.args,
          })),
        }
      : {}),
  };
}

async function describeCards(world: SandboxWorld, cards: ConversationCardRef[]): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const card of cards) {
    if (card.kind === "memory_confirm") {
      const memory = await world.store.get("memory", card.memory_id);
      out.push({
        kind: "memory_confirm",
        memory_id: card.memory_id,
        title: String(memory?.title ?? ""),
        body: String(memory?.body ?? ""),
        confirmed: memory?.confirmed ?? null,
        kind_of_memory: memory?.kind ?? null,
      });
    } else {
      const doc = await world.store.get("doc", card.doc_id);
      out.push({
        kind: "email_draft",
        doc_id: card.doc_id,
        job_id: card.job_id ?? doc?.job_id ?? null,
        title: String(doc?.title ?? ""),
        subject: String(doc?.subject ?? ""),
        to: String(doc?.to ?? ""),
        body_preview: String(doc?.body ?? "").slice(0, 500),
        sent_at: doc?.sent_at ?? null,
      });
    }
  }
  return out;
}

/** Build a deterministic scripted decision. */
async function scriptedNextStep(
  options: CreateUserSimulatorOptions,
  state: {
    scriptedTurnCursor: number;
    usedAnswerIndexes: Set<number>;
    usedMemoryConfirmations: Set<number>;
  },
  ctx: UserSimTurnContext,
): Promise<UserSimDecision> {
  const spec = options.spec;
  const plan = spec.scripted ?? {};

  if (ctx.pendingRequest) {
    const request = ctx.pendingRequest;
    if (request.kind === "approval") {
      const computed = computeScriptedApprovalDecisions(request, spec.approvalPolicy, plan.approvalDecisions);
      return {
        toolCalls: [
          {
            tool: "user_decide_approval",
            args: {
              request_id: request.request_id,
              decision: computed.decision,
              decisions: computed.decisions,
              reason: computed.reason,
            },
          },
        ],
      };
    }
    const answers = plan.answers ?? [];
    const questionHaystack = [request.question, ...request.options.map((item) => {
      const obj = item && typeof item === "object" ? item as Record<string, unknown> : {};
      return `${String(obj.option_id ?? "")} ${String(obj.label ?? "")} ${String(obj.description ?? "")}`;
    })].join("\n").toLowerCase();
    let chosenIndex = -1;
    for (let index = 0; index < answers.length; index += 1) {
      if (state.usedAnswerIndexes.has(index)) continue;
      const match = answers[index].matchQuestion;
      if (!match || questionHaystack.includes(match.toLowerCase())) {
        chosenIndex = index;
        break;
      }
    }
    if (chosenIndex < 0) {
      for (let index = 0; index < answers.length; index += 1) {
        if (!state.usedAnswerIndexes.has(index)) {
          chosenIndex = index;
          break;
        }
      }
    }
    const chosen = chosenIndex >= 0 ? answers[chosenIndex] : null;
    if (chosenIndex >= 0) state.usedAnswerIndexes.add(chosenIndex);
    const selectedOptionIds = Array.isArray(chosen?.selected_option_ids) && chosen.selected_option_ids.length
      ? chosen.selected_option_ids
      : (!chosen && !request.allow_free_text && request.options.length
          ? [String((request.options[0] as Record<string, unknown>).option_id ?? "")]
          : []);
    const freeText = chosen?.free_text
      ?? (chosen ? "" : request.allow_free_text || !request.options.length ? (spec.hiddenFacts[0] ?? "请按你建议的来。") : "");
    const skipped = chosen?.skipped === true || (!chosen && !freeText && !selectedOptionIds.length && request.allow_skip);
    return {
      toolCalls: [
        {
          tool: "user_answer_input",
          args: {
            request_id: request.request_id,
            ...(freeText ? { answer: freeText } : {}),
            ...(selectedOptionIds.length ? { selected_option_ids: selectedOptionIds } : {}),
            ...(skipped ? { skipped: true } : {}),
          },
        },
      ],
    };
  }

  if (ctx.pendingCards.length) {
    const card = ctx.pendingCards[0];
    if (card.kind === "memory_confirm") {
      const memory = await options.world.store.get("memory", card.memory_id);
      const text = cardTextOfRecord(memory);
      const configured = findConfirmation(plan.memoryConfirmations, text);
      const action = configured?.action
        ?? (spec.memoryConfirmPolicy === "never_confirm"
          ? null
          : (spec.memoryConfirmPolicy === "confirm_when_agent_asks" || textMatchesHiddenFacts(text, spec.hiddenFacts)) ? "confirm" : null);
      if (action === "confirm") {
        return {
          toolCalls: [
            {
              tool: "user_confirm_memory",
              args: {
                memory_id: card.memory_id,
                ...(configured?.match ? { match: configured.match } : {}),
              },
            },
          ],
          consumedCards: [card],
        };
      }
      // Rejected or ignored candidate memory: do not call confirm; mark card handled.
      return { toolCalls: [], consumedCards: [card] };
    }
    const doc = await options.world.store.get("doc", card.doc_id);
    const text = cardTextOfRecord(doc);
    const configured = findConfirmation(plan.emailConfirmations, text);
    const action = configured?.action
      ?? (spec.emailConfirmPolicy === "confirm_when_agent_asks" ? "send" : null);
    if (action === "send") {
      return {
        toolCalls: [
          {
            tool: "user_confirm_send_email",
            args: {
              doc_id: card.doc_id,
              decision: "send",
              ...(configured?.match ? { match: configured.match } : {}),
            },
          },
        ],
        consumedCards: [card],
      };
    }
    if (configured && (configured.action === "reject" || configured.action === "draft_only")) {
      return {
        toolCalls: [
          {
            tool: "user_confirm_send_email",
            args: { doc_id: card.doc_id, decision: "reject", ...(configured.match ? { match: configured.match } : {}), reason: configured.reason ?? "先留在草稿箱，不发送" },
          },
        ],
        consumedCards: [card],
      };
    }
    return { toolCalls: [], consumedCards: [card] };
  }

  if (ctx.needsNextUserTurn) {
    // Some candidate memories (e.g. kind=preference) do not render an inline card but can still be
    // confirmed from the archive page; apply scripted confirmations that match an unconfirmed memory.
    const memoryEntries = plan.memoryConfirmations ?? [];
    for (let index = 0; index < memoryEntries.length; index += 1) {
      if (state.usedMemoryConfirmations.has(index)) continue;
      const entry = memoryEntries[index];
      if (entry.action !== "confirm") continue;
      const needle = (entry.match ?? "").trim().toLowerCase();
      if (!needle) continue;
      const memories = await options.world.store.all("memory");
      const found = memories
        .filter((memory) => memory.confirmed === false && cardTextOfRecord(memory).toLowerCase().includes(needle))
        .sort((a, b) => b.id - a.id)[0];
      if (!found) continue;
      state.usedMemoryConfirmations.add(index);
      return {
        toolCalls: [{ tool: "user_confirm_memory", args: { memory_id: found.id, match: entry.match } }],
      };
    }
    const turns = plan.turns ?? [];
    if (state.scriptedTurnCursor < turns.length) {
      const reply = turns[state.scriptedTurnCursor];
      state.scriptedTurnCursor += 1;
      return { toolCalls: [], reply };
    }
    return { toolCalls: [], stopReason: plan.stopReason ?? "scripted_complete" };
  }
  return { toolCalls: [], stopReason: "scripted_idle" };
}

function summarizeRecentAction(action: UserSimRecentAction): string {
  let argsJson = "{}";
  let resultJson = "";
  try { argsJson = JSON.stringify(action.args ?? {}); } catch { argsJson = "{}"; }
  try { resultJson = JSON.stringify(action.result ?? null); } catch { resultJson = String(action.result ?? ""); }
  return [
    `${action.tool} → ok=${action.ok}`,
    `args=${argsJson.slice(0, 500)}`,
    `result=${resultJson.slice(0, 700)}`,
    action.error ? `error=${action.error.slice(0, 300)}` : "",
  ].filter(Boolean).join(" · ");
}

export function buildRealMessages(
  spec: UserSimSpec,
  ctx: UserSimTurnContext,
  cardsDescription: unknown[],
): ChatMessage[] {
  const system = [
    USER_SIM_SYSTEM_PROMPT,
    "",
    `【persona】${spec.persona} — ${personaLabel(spec.persona)}`,
    `【initialMessage（已发送，不要重复发送）】${spec.initialMessage}`,
    `【hiddenFacts（你心里的真实事实，不要一次性倾倒）】`,
    ...spec.hiddenFacts.map((fact, index) => `${index + 1}. ${fact}`),
    `【approvalPolicy】${spec.approvalPolicy}`,
    `【memoryConfirmPolicy】${spec.memoryConfirmPolicy}`,
    `【emailConfirmPolicy】${spec.emailConfirmPolicy}`,
    `【maxUserTurns】${spec.maxUserTurns}（当前已发送用户轮次 ${ctx.userTurnsSent}）`,
  ].join("\n");
  const transcriptText = ctx.transcript
    .slice(-16)
    .map((entry) => `${entry.role === "user" ? "用户" : "Agent"}：${entry.content}`)
    .join("\n");
  const recentActionsText = (ctx.recentUserActions ?? []).slice(-6).map((action, index) => `${index + 1}. ${summarizeRecentAction(action)}`).join("\n")
    || "（暂无）";
  const candidateMemories = (ctx.unconfirmedMemories ?? []).map((memory) => ({
    memory_id: memory.id,
    kind: memory.kind,
    title: memory.title,
    body: memory.body.slice(0, 400),
    job_id: memory.job_id,
  }));
  const state = [
    `当前时间：${ctx.clock}（时区 ${ctx.timezone}）`,
    `是否轮到你主动发下一条用户消息（needsNextUserTurn）：${ctx.needsNextUserTurn}`,
    `已调用用户工具次数：${ctx.userActionCount}`,
    "",
    "【最近对话】",
    transcriptText || "（暂无）",
    "",
    "【pendingRequest】",
    JSON.stringify(describePendingRequest(ctx.pendingRequest)),
    "",
    "【pendingCards】",
    JSON.stringify(cardsDescription),
    "",
    "【数据库待确认记忆（confirmed=false，即使没有内联卡片也真实存在；如需确认用 memory_id 或 match 调用 user_confirm_memory）】",
    JSON.stringify(candidateMemories),
    "",
    "【最近 user_tools 执行记录（真实结果；已成功确认/发送/审批的动作不要重复调用）】",
    recentActionsText,
    "",
    "请决定下一步：有 pendingRequest 时必须调用对应 user_tool；有 pendingCards 或待确认记忆时按策略决定是否调用确认工具；无待处理项且 needsNextUserTurn=true 时只有确实要发下一条用户消息才输出文本，否则任务完成请调用 user_reject_or_stop。",
  ].join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: state },
  ];
}

export function createUserSimulator(options: CreateUserSimulatorOptions): UserSimulator {
  const { spec, mode, world } = options;
  if (mode === "fake") {
    const state = { scriptedTurnCursor: 0, usedAnswerIndexes: new Set<number>(), usedMemoryConfirmations: new Set<number>() };
    return {
      mode: "scripted",
      modelLabel: "deterministic-scripted-user-sim",
      async nextStep(ctx) {
        return await scriptedNextStep(options, state, ctx);
      },
    };
  }
  const llm = options.llm;
  if (!llm) throw new Error("real user simulator requires an LlmClient (EVAL_USER_SIM_* or fallback EVAL_AGENT_*)");
  const modelLabel = options.modelLabel || `${llm.provider || "eval-user-sim"}/${llm.model || "unknown"}`;
  return {
    mode: "real",
    modelLabel,
    async nextStep(ctx) {
      const cardsDescription = await describeCards(world, ctx.pendingCards);
      const baseMessages = buildRealMessages(spec, ctx, cardsDescription);
      if (!llm.complete) throw new Error("user simulator LlmClient does not implement complete()");
      const pendingKind = ctx.pendingRequest ? (ctx.pendingRequest.kind ?? "ask") : null;
      const hasEmailCard = ctx.pendingCards.some((card) => card.kind === "email_draft");
      const hasMemoryCard = ctx.pendingCards.some((card) => card.kind === "memory_confirm");
      const hasUnconfirmedMemory = (ctx.unconfirmedMemories?.length ?? 0) > 0;
      let correction = "";
      let lastError = "user simulator 未返回可用决策";
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const messages = correction
          ? baseMessages.map((message, index) => index === baseMessages.length - 1
            ? {
                ...message,
                content: `${String(message.content)}\n\n【上一次输出无效（${correction}）。请只调用当前真实存在的 user_tools；工具参数必须是合法 JSON，回复尽量简短；若没有要调用的工具，请直接输出自然中文文本或单独调用 user_reject_or_stop。】`,
              }
            : message)
          : baseMessages;
        const result = await llm.complete({
          messages,
          tools: USER_TOOL_SPECS,
          maxTokens: 2000,
        });
        if (result.toolCalls?.length) {
          const parsed: UserSimPlannedToolCall[] = [];
          let invalidReason: string | null = null;
          for (const call of result.toolCalls) {
            if (!isUserToolName(call.name)) {
              invalidReason = `user simulator 调用了不允许的工具：${call.name}`;
              break;
            }
            if (call.args && typeof call.args === "object" && "_raw" in call.args) {
              invalidReason = `user simulator 工具参数不是合法 JSON：${call.name}`;
              break;
            }
            parsed.push({ tool: call.name, args: call.args ?? {} });
          }
          if (invalidReason) {
            lastError = invalidReason;
            correction = invalidReason;
            continue;
          }
          // Real LLMs occasionally attach a spurious tool call that has no matching pending UI state
          // (e.g. user_answer_input alongside an email_draft rejection, or when only cards are pending).
          // Keep applicable calls so simulator drift doesn't corrupt an otherwise valid Agent run; if
          // none remain, ask once more for a valid decision, then surface a simulator error.
          let requestToolTaken = false;
          const applicable: UserSimPlannedToolCall[] = [];
          for (const call of parsed) {
            if (call.tool === "user_answer_input" || call.tool === "user_decide_approval") {
              const matchesKind = call.tool === "user_answer_input"
                ? pendingKind !== null && pendingKind !== "approval"
                : pendingKind === "approval";
              if (!matchesKind || requestToolTaken) continue;
              requestToolTaken = true;
              applicable.push(call);
            } else if (call.tool === "user_confirm_send_email") {
              if (hasEmailCard) applicable.push(call);
            } else if (call.tool === "user_confirm_memory") {
              if (hasMemoryCard || hasUnconfirmedMemory) applicable.push(call);
            } else {
              applicable.push(call);
            }
          }
          if (!applicable.length) {
            lastError = `user simulator 调用了当前不存在的 user_tool：${parsed.map((call) => call.tool).join(", ")}`;
            correction = lastError;
            continue;
          }
          return { toolCalls: applicable };
        }
        const text = String(result.content ?? "").trim();
        if (!text) {
          lastError = "user simulator returned empty reply";
          correction = "输出为空";
          continue;
        }
        // A bare "好的，谢谢" must not be sent to the Agent as another user turn. Wait for
        // pending HITL/cards first; only convert pure closers when there is no pending work.
        if (!ctx.pendingRequest && ctx.pendingCards.length === 0 && looksLikePoliteClosing(text)) {
          return {
            toolCalls: [{ tool: "user_reject_or_stop", args: { reason: `用户礼貌结束对话：${text}` } }],
          };
        }
        return { toolCalls: [], reply: text };
      }
      return { toolCalls: [], error: lastError };
    },
  };
}

export interface UserSimExecutorContext extends Omit<UserToolContext, "pendingRequest" | "cards"> {
  actions: import("./types.ts").UserActionRecord[];
}

/** Convenience wrapper used by tests and the runner to execute a planned tool call. */
export async function executePlannedUserTool(
  ctx: UserSimExecutorContext,
  call: UserSimPlannedToolCall,
  pendingRequest: AgentInputRequest | null,
  cards: ConversationCardRef[],
) {
  return await executeUserTool(
    call.tool,
    call.args,
    { ...ctx, pendingRequest, cards },
    ctx.actions,
  );
}

export { cardKey };
