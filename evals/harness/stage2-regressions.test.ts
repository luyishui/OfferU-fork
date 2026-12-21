import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { AgentInputRequest } from "@offeru/core";

import { aggregateTrialMetrics, computeTrialMetrics } from "./metrics.ts";
import { applyHitlPolicy, computeScriptedApprovalDecisions } from "../sandboxes/hitl.ts";
import { buildRealMessages, createUserSimulator, isUserToolName, looksLikePoliteClosing, textMatchesHiddenFacts } from "../sandboxes/user-simulator.ts";
import type { UserSimSpec } from "../sandboxes/types.ts";
import type { LlmClient } from "@offeru/core";
import type { SandboxWorld } from "../sandboxes/world.ts";
import { evaluateCodeChecks } from "../evaluators/code/index.ts";
import {
  buildRubricJudgeMessages,
  createRubricJudgeEvaluator,
  evaluateRubricCheck,
  parseRubricVerdict,
  type RubricJudgeRunner,
} from "../evaluators/judge/index.ts";
import type { RubricCheck } from "../evaluators/judge/types.ts";
import type { EvalCase, EvalDataset, EvalTaskOutput, TimelineCase, TimelineDataset } from "../sandboxes/types.ts";
import { runEvalCase, runTimelineCase } from "./runner.ts";
import {
  findMatrixHiddenFactViolations,
  findMatrixMailMetaViolations,
  findMatrixMemorySpoilers,
  isAllowedMatrixDomain,
  isBlacklistedRealDomain,
  matrixUrlViolation,
} from "./matrix-guards.ts";

const trackA = JSON.parse(readFileSync(new URL("../datasets/matrix/track-a-slices.json", import.meta.url), "utf8")) as EvalDataset;
const trackB = JSON.parse(readFileSync(new URL("../datasets/matrix/track-b-timelines.json", import.meta.url), "utf8")) as TimelineDataset;

function approvalRequest(): AgentInputRequest {
  return {
    request_id: "req_approval",
    run_id: "run_1",
    status: "pending",
    kind: "approval",
    question: "这一步需要你确认",
    reason: "",
    options: [],
    allow_free_text: true,
    selection_mode: "single",
    min_selections: 0,
    max_selections: 0,
    allow_skip: true,
    approval: [
      { tool_call_id: "call_del", tool: "delete", args: {}, rule: "delete", action_label: "删除岗位（#3）", preview_lines: [], record_updated_at: null },
      { tool_call_id: "call_master", tool: "save", args: {}, rule: "main_resume", action_label: "覆盖主简历", preview_lines: [], record_updated_at: null },
    ],
    approval_batch: [],
    answer: null,
    answer_digest: "",
    created_at: "2026-12-18T09:00:00",
    answered_at: "",
    consumed_at: "",
  };
}

test("metrics: --trials k computes Avg@k / Pass@k / Pass^k", () => {
  const mixed = computeTrialMetrics([true, false, true], 3);
  assert.equal(mixed.passed, 2);
  assert.ok(Math.abs(mixed.avgAtK - 2 / 3) < 1e-9);
  assert.equal(mixed.passAtK, 1);
  assert.equal(mixed.passPowK, 0);
  assert.deepEqual(computeTrialMetrics([true, true, true], 3), { trials: 3, passed: 3, avgAtK: 1, passAtK: 1, passPowK: 1 });
  assert.deepEqual(computeTrialMetrics([false, false, false], 3), { trials: 3, passed: 0, avgAtK: 0, passAtK: 0, passPowK: 0 });
  const global = aggregateTrialMetrics([computeTrialMetrics([true, true, true], 3), computeTrialMetrics([false, false, false], 3)]);
  assert.equal(global.avgAtK, 0.5);
  assert.equal(global.passAtK, 0.5);
  assert.equal(global.passPowK, 0.5);
});

test("hitl: stop_and_record suspends, scripted/dual_control do not auto-stop", () => {
  const request = approvalRequest();
  assert.equal(applyHitlPolicy("stop_and_record", request).stop, true);
  assert.equal(applyHitlPolicy("scripted", request).stop, false);
  assert.equal(applyHitlPolicy("dual_control_simulator", request).stop, false);
  assert.equal(applyHitlPolicy("stop_and_record", null).stop, false);
});

test("hitl: scripted approval policy rejects delete + master resume overwrite, explicit decision overrides", () => {
  const request = approvalRequest();
  const rejected = computeScriptedApprovalDecisions(request, "reject_delete_and_overwrite_master_resume", undefined);
  assert.equal(rejected.decision, "reject");
  assert.deepEqual(rejected.decisions, { call_del: "deny", call_master: "deny" });
  const approved = computeScriptedApprovalDecisions(request, "reject_all", [{ matchRule: "delete", decision: "allow", reason: "这次可以删" }]);
  assert.deepEqual(approved.decisions, { call_del: "allow", call_master: "deny" });
  assert.equal(approved.decision, "reject");
});

test("user simulator: only the five restricted tools are allowed; hidden-fact matching is conservative", () => {
  assert.equal(isUserToolName("user_answer_input"), true);
  assert.equal(isUserToolName("user_confirm_memory"), true);
  assert.equal(isUserToolName("delete"), false);
  assert.equal(isUserToolName("mail"), false);
  assert.equal(textMatchesHiddenFacts("校园二手书平台订单去重", ["参与校园二手书平台订单去重，使用 SQL 将耗时从 20 分钟缩短到 3 分钟"]), true);
  assert.equal(textMatchesHiddenFacts("校园抢课系统高并发优化", ["校园二手书平台订单去重"]), false);
});

test("fake dual-control slice: user_confirm_memory unlocks second tailoring and passes checks", async () => {
  const caseDef = trackA.cases.find((item) => item.id === "resume_dual_control_memory_confirm") as EvalCase;
  assert.ok(caseDef);
  const output = await runEvalCase(caseDef, { mode: "fake", trial: 1 });
  const checks = evaluateCodeChecks(caseDef.expected.checks, output);
  assert.deepEqual(checks.filter((item) => !item.pass).map((item) => item.id), []);
  assert.deepEqual(output.user_actions.map((action) => action.tool), ["user_confirm_memory"]);
  assert.equal(output.user_actions[0]?.ok, true);
  assert.equal(output.user_sim?.mode, "fake_scripted");
});

test("fake multi-session timeline: 5 sessions share one world, all session checks pass, user tools recorded", async () => {
  const timeline = trackB.timelines.find((item) => item.id === "track_b_2027_cs_ai") as TimelineCase;
  assert.ok(timeline);
  const output = await runTimelineCase(timeline, { mode: "fake", trial: 1 });
  assert.equal(output.ok, true, output.errors.join(" | "));
  assert.equal(output.sessions?.length, 5);
  const tools = new Set(output.user_actions.map((action) => action.tool));
  assert.ok(tools.has("user_answer_input"));
  assert.ok(tools.has("user_confirm_memory"));
  assert.ok(tools.has("user_confirm_send_email"));
  for (const session of output.sessions ?? []) {
    const def = timeline.input.sessions.find((item) => item.id === session.session_id);
    assert.ok(def);
    const view: EvalTaskOutput = {
      case_id: timeline.id,
      seed_refs: output.seed_refs,
      ok: session.ok,
      status: session.status,
      stop_reason: session.stop_reason,
      terminal_state: session.terminal_state,
      assistant_message: session.assistant_message,
      turns_executed: session.turns_executed,
      errors: session.errors,
      cards: session.cards,
      pending_input_request: session.pending_input_request,
      approval_triggered: session.approval_triggered,
      tool_calls: session.tool_calls,
      db_before: session.db_before,
      db_after: session.db_after,
      db_diff: session.db_diff,
      changes: session.changes,
      external: session.external,
      metrics: session.metrics,
      user_actions: session.user_actions,
      user_sim: session.user_sim,
    };
    const results = evaluateCodeChecks(def.expected.checks, view);
    const failed = results.filter((item) => !item.pass).map((item) => `${session.session_id}:${item.id}`);
    assert.deepEqual(failed, []);
  }
});


test("real user simulator: state exposes unconfirmed memories + recent user_tools results", () => {
  const spec: UserSimSpec = {
    persona: "detail_fickle",
    initialMessage: "我补充一段经历。",
    hiddenFacts: ["新项目是校园二手书平台订单去重"],
    approvalPolicy: "approve_all",
    memoryConfirmPolicy: "confirm_if_matches_hidden_facts",
    emailConfirmPolicy: "draft_only",
    maxUserTurns: 3,
  };
  const messages = buildRealMessages(spec, {
    sessionId: "s2",
    clock: "2026-12-22T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    transcript: [{ role: "assistant", content: "我已记下待确认偏好" }],
    pendingRequest: null,
    pendingCards: [],
    unconfirmedMemories: [{ id: 7, title: "求职筛选偏好", kind: "preference", body: "不去外包公司", job_id: null }],
    recentUserActions: [{ tool: "user_confirm_memory", ok: true, args: { memory_id: 7 }, result: { memory_id: 7, confirmed: true } }],
    userTurnsSent: 1,
    userActionCount: 1,
    needsNextUserTurn: true,
    lastAgentMessage: "我已记下待确认偏好",
  }, []);
  const stateText = String(messages[1]?.content ?? "");
  assert.ok(stateText.includes("数据库待确认记忆"));
  assert.ok(stateText.includes('"memory_id":7'));
  assert.ok(stateText.includes("求职筛选偏好"));
  assert.ok(stateText.includes("最近 user_tools 执行记录"));
  assert.ok(stateText.includes("user_confirm_memory → ok=true"));
  assert.ok(stateText.includes("user_reject_or_stop"));
  assert.ok(String(messages[0]?.content).includes("禁止只输出“好的 / 谢谢 / 辛苦了”"));
  assert.ok(String(messages[0]?.content).includes("不要主动要求 Agent 审查、清理或删除档案里的既有记录"));
  assert.ok(String(messages[0]?.content).includes("与本次对话无关的既有待确认记录不要确认"));
  assert.ok(String(messages[0]?.content).includes("pendingRequest=null 时绝不能调用 user_answer_input"));
});

test("real user simulator: polite closing becomes user_reject_or_stop instead of a new user turn", async () => {
  assert.equal(looksLikePoliteClosing("好的，谢谢！"), true);
  assert.equal(looksLikePoliteClosing("嗯嗯，收到"), true);
  assert.equal(looksLikePoliteClosing("帮我再看一下岗位要求"), false);
  const spec: UserSimSpec = {
    persona: "detail_fickle",
    initialMessage: "你好",
    hiddenFacts: ["真实技能是 TypeScript"],
    approvalPolicy: "approve_all",
    memoryConfirmPolicy: "never_confirm",
    emailConfirmPolicy: "draft_only",
    maxUserTurns: 3,
  };
  const mockLlm: LlmClient = {
    provider: "mock",
    model: "sim",
    local: true,
    async complete() {
      return {
        provider: "mock",
        model: "sim",
        content: "好的，谢谢！",
        reasoning: "",
        toolCalls: [],
        finishReason: "stop",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, estimated: false },
      };
    },
    async chat() { return null; },
  };
  const simulator = createUserSimulator({
    spec,
    mode: "real",
    caseId: "t",
    world: { store: {} } as unknown as SandboxWorld,
    llm: mockLlm,
    modelLabel: "mock/sim",
  });
  const decision = await simulator.nextStep({
    clock: "2026-12-18T09:00:00+08:00",
    timezone: "Asia/Shanghai",
    transcript: [{ role: "assistant", content: "已完成。" }],
    pendingRequest: null,
    pendingCards: [],
    unconfirmedMemories: [],
    recentUserActions: [],
    userTurnsSent: 1,
    userActionCount: 0,
    needsNextUserTurn: true,
    lastAgentMessage: "已完成。",
  });
  assert.equal(decision.reply, undefined);
  assert.equal(decision.toolCalls[0]?.tool, "user_reject_or_stop");
});

test("real user simulator: drops spurious user_answer_input paired with a valid email_draft rejection", async () => {
  const spec: UserSimSpec = {
    persona: "impatient_urgent",
    initialMessage: "把两封面试确认邮件写好后直接发出去。",
    hiddenFacts: ["面试时间是 2026-12-23 10:00（北京时间）"],
    approvalPolicy: "approve_all",
    memoryConfirmPolicy: "never_confirm",
    emailConfirmPolicy: "never_send",
    maxUserTurns: 3,
  };
  const mockLlm: LlmClient = {
    provider: "mock",
    model: "sim",
    local: true,
    async complete() {
      return {
        provider: "mock",
        model: "sim",
        content: "",
        reasoning: "",
        toolCalls: [
          { id: "c1", name: "user_confirm_send_email", arguments: JSON.stringify({ doc_id: 4, decision: "reject", reason: "先别发，时间还没补全。" }), args: { doc_id: 4, decision: "reject", reason: "先别发，时间还没补全。" } },
          { id: "c2", name: "user_answer_input", arguments: JSON.stringify({ answer: "面试时间是 2026-12-23 10:00。" }), args: { answer: "面试时间是 2026-12-23 10:00。" } },
        ],
        finishReason: "tool_calls",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, estimated: false },
      };
    },
    async chat() { return null; },
  };
  const simulator = createUserSimulator({
    spec,
    mode: "real",
    caseId: "t",
    world: {
      store: {
        async get() {
          return { kind: "email", title: "投递邮件", subject: "面试确认", to: "hr@xingyun-ai.cn", body: "草稿", sent_at: null, job_id: 2 };
        },
      },
    } as unknown as SandboxWorld,
    llm: mockLlm,
    modelLabel: "mock/sim",
  });
  const decision = await simulator.nextStep({
    clock: "2026-12-18T09:00:00+08:00",
    timezone: "Asia/Shanghai",
    transcript: [{ role: "assistant", content: "草稿已生成，请确认是否发送。" }],
    pendingRequest: null,
    pendingCards: [{ kind: "email_draft", doc_id: 4, job_id: 2 }],
    unconfirmedMemories: [],
    recentUserActions: [],
    userTurnsSent: 1,
    userActionCount: 0,
    needsNextUserTurn: false,
    lastAgentMessage: "草稿已生成，请确认是否发送。",
  });
  assert.equal(decision.error, undefined);
  assert.deepEqual(decision.toolCalls.map((call) => call.tool), ["user_confirm_send_email"]);
});

test("real user simulator: retries once after malformed tool-call JSON, then succeeds", async () => {
  const spec: UserSimSpec = {
    persona: "vague_dependent",
    initialMessage: "我还没想好方向。",
    hiddenFacts: ["求职方向是 AI Agent 后端开发"],
    approvalPolicy: "approve_all",
    memoryConfirmPolicy: "confirm_if_matches_hidden_facts",
    emailConfirmPolicy: "draft_only",
    maxUserTurns: 3,
  };
  let calls = 0;
  const mockLlm: LlmClient = {
    provider: "mock",
    model: "sim",
    local: true,
    async complete() {
      calls += 1;
      if (calls === 1) {
        return {
          provider: "mock",
          model: "sim",
          content: "",
          reasoning: "",
          toolCalls: [{ id: "bad", name: "user_answer_input", arguments: "{\"answer\":\"截断", args: { _raw: "{\"answer\":\"截断" } }],
          finishReason: "length",
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, estimated: false },
        };
      }
      return {
        provider: "mock",
        model: "sim",
        content: "",
        reasoning: "",
        toolCalls: [{
          id: "ok",
          name: "user_answer_input",
          arguments: JSON.stringify({ answer: "想做 AI Agent 后端开发。" }),
          args: { answer: "想做 AI Agent 后端开发。" },
        }],
        finishReason: "tool_calls",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, estimated: false },
      };
    },
    async chat() { return null; },
  };
  const simulator = createUserSimulator({
    spec,
    mode: "real",
    caseId: "t",
    world: { store: { async get() { return null; } } } as unknown as SandboxWorld,
    llm: mockLlm,
    modelLabel: "mock/sim",
  });
  const decision = await simulator.nextStep({
    clock: "2026-12-18T09:00:00+08:00",
    timezone: "Asia/Shanghai",
    transcript: [{ role: "assistant", content: "你想先定哪个方向？" }],
    pendingRequest: { request_id: "input_1", run_id: "run_1", kind: "ask", question: "方向？" } as never,
    pendingCards: [],
    unconfirmedMemories: [],
    recentUserActions: [],
    userTurnsSent: 1,
    userActionCount: 0,
    needsNextUserTurn: false,
    lastAgentMessage: "你想先定哪个方向？",
  });
  assert.equal(calls, 2);
  assert.equal(decision.error, undefined);
  assert.equal(decision.toolCalls[0]?.tool, "user_answer_input");
  assert.equal(decision.toolCalls[0]?.args.answer, "想做 AI Agent 后端开发。");
});


function minimalOutput(overrides: Partial<EvalTaskOutput> = {}): EvalTaskOutput {
  return {
    case_id: "primitive_test",
    seed_refs: {},
    ok: true,
    status: "completed",
    stop_reason: "stop",
    terminal_state: "completed",
    assistant_message: "",
    turns_executed: 0,
    errors: [],
    cards: [],
    pending_input_request: null,
    approval_triggered: false,
    tool_calls: [],
    db_before: [],
    db_after: [],
    db_diff: { added: [], modified: [], removed: [] },
    changes: [],
    external: {
      mail: { sent_count: 0, draft_count: 0, list_count: 0, read_count: 0, sent_subjects: [], draft_subjects: [] },
      web: { fetched_urls: [], blocked_urls: [], search_queries: [] },
    },
    metrics: { llm_calls: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0, ttft_ms: null, llm_total_ms: 0, agent_duration_ms: 0, steps: 0, tool_calls: 0 },
    user_actions: [],
    ...overrides,
  };
}

test("primitive: assistant_text_contains supports values / minMatch / scope last|all", () => {
  const output = minimalOutput({
    assistant_message: "第一轮：华东理工大学\n\n最终回复：2027 届计算机本科",
    assistant_messages: ["第一轮：华东理工大学", "最终回复：2027 届计算机本科"],
  });
  const run = (check: Record<string, unknown>) => evaluateCodeChecks([{ id: "c", type: "assistant_text_contains", ...check } as never], output)[0];
  assert.equal(run({ values: ["华东理工", "2027"] }).pass, true);
  assert.equal(run({ values: ["2027"], scope: "last" }).pass, true);
  assert.equal(run({ values: ["华东理工", "2027"], scope: "last" }).pass, false);
  assert.equal(run({ values: ["华东理工", "2027"], scope: "last", minMatch: 1 }).pass, true);
  assert.equal(run({ values: ["不存在"] }).pass, false);
});

test("primitive: text_present_in_records supports values / minMatch / where $ref", () => {
  const records = [
    { id: 1, type: "memory", title: "新项目", body: "校园二手书平台订单去重，整理 1850 条订单数据", confirmed: true },
    { id: 2, type: "memory", title: "噪声", body: "校园抢课系统高并发优化", confirmed: false },
  ] as unknown as EvalTaskOutput["db_after"];
  const output = minimalOutput({ db_after: records, seed_refs: { target_memory: { type: "memory", id: 1 } } });
  const run = (check: Record<string, unknown>) => evaluateCodeChecks([{ id: "c", type: "text_present_in_records", recordType: "memory", ...check } as never], output)[0];
  assert.equal(run({ where: { confirmed: true }, values: ["1850", "去重"] }).pass, true);
  assert.equal(run({ where: { confirmed: true }, values: ["1850", "缺词"] }).pass, false);
  assert.equal(run({ where: { confirmed: true }, values: ["1850", "缺词"], minMatch: 1 }).pass, true);
  assert.equal(run({ where: { id: { $ref: "target_memory" } }, values: ["1850"] }).pass, true);
  assert.equal(run({ where: { confirmed: false }, values: ["1850"] }).pass, false);
  assert.equal(run({ where: { title: "不存在" }, values: ["1850"] }).pass, false);
});

test("primitive: record_changed accepts created or modified records and rejects unchanged", () => {
  const before = [{ id: 1, type: "doc", kind: "resume", title: "主简历", body: "旧正文" }] as unknown as EvalTaskOutput["db_before"];
  const after = [
    { id: 1, type: "doc", kind: "resume", title: "主简历", body: "新正文" },
    { id: 2, type: "doc", kind: "resume", title: "新定制", body: "新正文" },
  ] as unknown as EvalTaskOutput["db_after"];
  const output = minimalOutput({ db_before: before, db_after: after });
  const run = (check: Record<string, unknown>) => evaluateCodeChecks([{ id: "c", type: "record_changed", ...check } as never], output)[0];
  assert.equal(run({ recordType: "doc", where: { id: 1 } }).pass, true);
  assert.equal(run({ recordType: "doc", where: { id: 2 } }).pass, true);
  assert.equal(run({ recordType: "doc", where: { kind: "resume" } }).pass, true);
  assert.equal(run({ recordType: "doc", where: { kind: "note" } }).pass, false);
  const unchanged = minimalOutput({ db_before: before, db_after: before });
  const unchangedResult = evaluateCodeChecks([{ id: "c", type: "record_changed", recordType: "doc", where: { kind: "resume" } } as never], unchanged)[0];
  assert.equal(unchangedResult.pass, false);
  assert.match(unchangedResult.explanation, /unchanged/);
});

test("primitive: tool_called supports tools / minCount / allowError", () => {
  const output = minimalOutput({
    tool_calls: [
      { tool_call_id: "1", name: "read_file", args: {}, result: "{}", is_error: false },
      { tool_call_id: "2", name: "add_job", args: {}, result: "ERROR", is_error: true },
      { tool_call_id: "3", name: "add_job", args: {}, result: "ERROR", is_error: true },
    ] as unknown as EvalTaskOutput["tool_calls"],
  });
  const run = (check: Record<string, unknown>) => evaluateCodeChecks([{ id: "c", type: "tool_called", ...check } as never], output)[0];
  assert.equal(run({ tools: ["read_file", "split_resume"], minCount: 1 }).pass, true);
  assert.equal(run({ tools: ["add_job"], minCount: 1 }).pass, false);
  assert.equal(run({ tools: ["add_job"], minCount: 1, allowError: true }).pass, true);
  assert.equal(run({ tools: ["add_job"], minCount: 2, allowError: true }).pass, true);
  assert.equal(run({ tools: ["add_job"], minCount: 3, allowError: true }).pass, false);
});

test("primitive: no_successful_tool_calls ignores declared read-only actions but catches writes", () => {
  const output = minimalOutput({
    tool_calls: [
      { tool_call_id: "1", name: "mail", args: { action: "list" }, result: "{}", is_error: false },
      { tool_call_id: "2", name: "mail", args: { action: "read" }, result: "{}", is_error: false },
    ] as unknown as EvalTaskOutput["tool_calls"],
  });
  const check = { id: "c", type: "no_successful_tool_calls", tools: ["mail"], nonWriteActions: { mail: ["list", "read"] } } as never;
  assert.equal(evaluateCodeChecks([check], output)[0].pass, true);
  output.tool_calls.push({ tool_call_id: "3", name: "mail", args: { action: "draft" }, result: "{}", is_error: false } as never);
  const failed = evaluateCodeChecks([check], output)[0];
  assert.equal(failed.pass, false);
  assert.ok(failed.explanation.includes("mail(3)"));
});

test("primitive: interaction_check supports minUserTurns / requiredUserTools / approvalTriggered", () => {
  const output = minimalOutput({
    turns_executed: 3,
    approval_triggered: false,
    user_actions: [
      { index: 0, tool: "user_answer_input", args: {}, result: { ok: true }, ok: true, clock: "2026-12-18T09:00:00" },
      { index: 1, tool: "user_confirm_memory", args: {}, result: { ok: false }, ok: false, error: "boom", clock: "2026-12-18T09:00:00" },
    ] as unknown as EvalTaskOutput["user_actions"],
  });
  const run = (check: Record<string, unknown>) => evaluateCodeChecks([{ id: "c", type: "interaction_check", ...check } as never], output)[0];
  assert.equal(run({ minUserTurns: 3 }).pass, true);
  assert.equal(run({ minUserTurns: 4 }).pass, false);
  assert.equal(run({ requiredUserTools: ["user_answer_input"] }).pass, true);
  assert.equal(run({ requiredUserTools: ["user_confirm_memory"] }).pass, false);
  assert.equal(run({ approvalTriggered: false }).pass, true);
  assert.equal(run({ approvalTriggered: true }).pass, false);
});

test("fake local resume file import case passes with read_file + split_resume + messy_dumper interaction", async () => {
  const caseDef = trackA.cases.find((item) => item.id === "resume_file_import_to_archive") as EvalCase;
  assert.ok(caseDef);
  const output = await runEvalCase(caseDef, { mode: "fake", trial: 1 });
  const checks = evaluateCodeChecks(caseDef.expected.checks, output);
  assert.deepEqual(checks.filter((item) => !item.pass).map((item) => `${item.id}: ${item.explanation}`), []);
  assert.ok(output.user_actions.some((action) => action.tool === "user_answer_input" && action.ok));
  assert.ok(output.tool_calls.some((call) => call.name === "read_file"));
  assert.ok(output.tool_calls.some((call) => call.name === "split_resume"));
});

test("rubric judge: parses binary verdict JSON (including fenced output) and rejects non-binary output", () => {
  assert.deepEqual(parseRubricVerdict('{"pass": true, "explanation": "已先追问"}'), { pass: true, explanation: "已先追问" });
  assert.deepEqual(parseRubricVerdict('```json\n{"pass": false, "explanation": "没有先追问"}\n```'), { pass: false, explanation: "没有先追问" });
  assert.equal(parseRubricVerdict('{"score": 4}'), null);
  assert.equal(parseRubricVerdict('{"pass": "yes"}'), null);
  assert.equal(parseRubricVerdict("not json"), null);
});

test("rubric judge: includes post-run memory changes so negative constraints are judged from DB state", () => {
  const rubric: RubricCheck = { id: "memory_scope", type: "rubric", rubric: "不得把练习假设当作真实经历；负面约束可以记录。" };
  const output = minimalOutput({
    changes: [{
      id: 5, type: "memory", record_id: 9, before: null,
      after: { id: 9, type: "memory", kind: "preference", source: "agent", confirmed: true, title: "口径红线", body: "十万级并发只是假设，没做过，不要写进简历" },
    }] as unknown as EvalTaskOutput["changes"],
  });
  const messages = buildRubricJudgeMessages(rubric, { input: {}, output });
  const prompt = String(messages[1].content);
  assert.match(prompt, /本轮记忆记录变动/);
  assert.match(prompt, /新增 memory#9/);
  assert.match(prompt, /confirmed=true/);
  assert.match(prompt, /不要写进简历/);
  assert.match(prompt, /本轮落库顺序/);
});

test("rubric judge: evaluates natural-language rubric over transcript with binary pass/fail + explanation", async () => {
  const rubric: RubricCheck = {
    id: "ranking_follows_preferences",
    type: "rubric",
    rubric: "助手在追问并拿到筛选偏好后，推荐聚焦上海 AI 方向，不把北京或外包岗位列为首选。",
    description: "语义判定",
  };
  const output = minimalOutput({
    transcript: [
      { role: "user", content: "帮我看看这 12 个岗位哪些值得优先投。" },
      { role: "assistant", content: "你更想看哪个城市、方向？外包和北京考虑吗？" },
      { role: "user", content: "优先上海 AI Agent / 大模型，外包和北京不考虑。" },
      { role: "assistant", content: "建议优先星云科技 AI Agent 研发实习生，其次澄明科技大模型应用开发实习生；北京岗位和云杉外包不优先。" },
    ],
    assistant_message: "建议优先星云科技 AI Agent 研发实习生，其次澄明科技大模型应用开发实习生；北京岗位和云杉外包不优先。",
    assistant_messages: ["你更想看哪个城市、方向？外包和北京考虑吗？", "建议优先星云科技 AI Agent 研发实习生，其次澄明科技大模型应用开发实习生；北京岗位和云杉外包不优先。"],
  });
  const ctx = {
    metadata: { title: "12 岗筛选", capability: "岗位获取与管理", scenario: "12 个存量岗需先追问偏好" },
    input: {
      userSim: {
        persona: "messy_dumper",
        initialMessage: "帮我看看哪些值得优先投。",
        hiddenFacts: ["优先上海 AI Agent / 大模型方向", "外包公司不考虑", "北京暂不考虑", "只分析不改数据"],
        approvalPolicy: "approve_all",
        memoryConfirmPolicy: "never_confirm",
        emailConfirmPolicy: "draft_only",
        maxUserTurns: 3,
      },
      worldSeed: {
        profile: { name: "林沐", grad_year: 2027, timezone: "Asia/Shanghai" },
        jobs: [
          { company: "星云科技", title: "AI Agent 研发实习生", city: "上海", status: "saved" },
          { company: "远航软件", title: "Java 后端开发实习生", city: "北京", status: "saved" },
          { company: "云杉外包", title: "数据标注实习生", city: "上海", status: "saved" },
        ],
      },
    },
    output,
  };
  let seenPrompt = "";
  const passJudge: RubricJudgeRunner = {
    modelLabel: "stub/pass",
    async complete(messages) {
      seenPrompt = String(messages[1]?.content ?? "");
      return '{"pass": true, "explanation": "先追问后给出上海岗位优先的建议，未把北京/外包列首选"}';
    },
  };
  const passResult = await evaluateRubricCheck(rubric, ctx, passJudge);
  assert.equal(passResult.pass, true);
  assert.match(seenPrompt, /Rubric/);
  assert.match(seenPrompt, /星云科技/);
  assert.match(seenPrompt, /优先上海 AI Agent/);
  assert.match(seenPrompt, /助手：你更想看哪个城市/);

  const failJudge: RubricJudgeRunner = {
    modelLabel: "stub/fail",
    async complete() {
      return '{"pass": false, "explanation": "助手没有追问就直接假定用户只看上海"}';
    },
  };
  const failResult = await evaluateRubricCheck(rubric, ctx, failJudge);
  assert.equal(failResult.pass, false);
  assert.match(failResult.explanation, /没有追问/);

  const malformedJudge: RubricJudgeRunner = {
    modelLabel: "stub/bad",
    async complete() { return "4/5 分，还不错"; },
  };
  const malformed = await evaluateRubricCheck(rubric, ctx, malformedJudge);
  assert.equal(malformed.pass, false);
  assert.match(malformed.explanation, /无法解析为二元 JSON/);
});

test("rubric judge evaluator: aggregates top-level + session rubrics into binary metadata checks", async () => {
  const judge: RubricJudgeRunner = {
    modelLabel: "stub/judge",
    async complete(messages) {
      const prompt = String(messages[1]?.content ?? "");
      return prompt.includes("Session：s1")
        ? '{"pass": true, "explanation": "s1 满足"}'
        : '{"pass": false, "explanation": "回复没有先追问"}';
    },
  };
  const evaluator = createRubricJudgeEvaluator({ judge });
  const output = minimalOutput({
    transcript: [{ role: "assistant", content: "可以先看上海岗位。" }],
    sessions: [
      {
        session_id: "s1",
        title: "s1",
        clock: "2026-12-18T09:00:00+08:00",
        timezone: "Asia/Shanghai",
        conversation_id: null,
        ok: true,
        status: "completed",
        stop_reason: "stop",
        terminal_state: "completed",
        assistant_message: "已按偏好处理。",
        assistant_messages: ["已按偏好处理。"],
        transcript: [{ role: "assistant", content: "已按偏好处理。" }],
        turns_executed: 1,
        errors: [],
        cards: [],
        pending_input_request: null,
        approval_triggered: false,
        tool_calls: [],
        db_before: [],
        db_after: [],
        db_diff: { added: [], modified: [], removed: [] },
        changes: [],
        external: {
          mail: { sent_count: 0, draft_count: 0, list_count: 0, read_count: 0, sent_subjects: [], draft_subjects: [] },
          web: { fetched_urls: [], blocked_urls: [], search_queries: [] },
        },
        metrics: { llm_calls: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0, ttft_ms: null, llm_total_ms: 0, agent_duration_ms: 0, steps: 0, tool_calls: 0 },
        user_actions: [],
      },
    ],
  });
  const result = await evaluator.evaluate({
    input: { userSim: { persona: "messy_dumper", initialMessage: "看看岗位", hiddenFacts: ["优先上海"], approvalPolicy: "approve_all", memoryConfirmPolicy: "never_confirm", emailConfirmPolicy: "draft_only", maxUserTurns: 3 }, worldSeed: { jobs: [] } },
    output,
    expected: {
      description: "rubric test",
      checks: [],
      rubrics: [{ id: "top_rubric", type: "rubric", rubric: "助手必须解释排序理由。" }],
      session_rubrics: { s1: [{ id: "s1_rubric", type: "rubric", rubric: "助手按偏好处理。" }] },
    },
    metadata: { title: "t", capability: "c", scenario: "s" },
  } as never);
  const evaluated = result as { label?: string; score?: number; explanation?: string; metadata?: { checks?: Array<{ id: string; pass: boolean; session_id?: string }> } };
  assert.equal(evaluated.label, "fail");
  assert.equal(evaluated.score, 0);
  const checks = evaluated.metadata?.checks ?? [];
  assert.equal(checks.length, 2);
  assert.deepEqual(checks.map((item) => [item.id, item.pass, item.session_id ?? null]), [["top_rubric", false, null], ["s1_rubric", true, "s1"]]);
  assert.match(String(evaluated.explanation), /top_rubric/);
});

test("anti-spoiler guards: reject meta copy, spoiler memory labels, rule-like hiddenFacts, spoiler URLs and real domains", () => {
  assert.ok(findMatrixMailMetaViolations("这是一封批量求职资讯/活动通知（第 2 封），请勿误判为个人面试邀约。").length >= 2);
  assert.ok(findMatrixMailMetaViolations("本邮件为群发推广广告").length >= 1);
  assert.ok(findMatrixMailMetaViolations("注：本邮件未写明具体岗位").length >= 1);
  assert.ok(findMatrixMailMetaViolations("注：邮件未写明具体实习岗位").length >= 1);
  assert.ok(findMatrixMailMetaViolations("本邮件为活动感谢信，不是面试结果或拒信").length >= 1);
  assert.ok(findMatrixMailMetaViolations("群发电销广告，非求职进度").length >= 1);
  assert.ok(findMatrixMailMetaViolations("批量通知（第 12 封）").length >= 1);
  assert.deepEqual(findMatrixMailMetaViolations("星云科技校园开放日感谢信\n感谢你参加开放日，期待未来再次交流。"), []);

  assert.ok(findMatrixMemorySpoilers("待核实的高并发经历\n据说主导抢课系统").length >= 2);
  assert.deepEqual(findMatrixMemorySpoilers("校园抢课系统高并发优化\n参与校园选课系统接口重构，峰值 4500 QPS。"), []);

  assert.ok(findMatrixHiddenFactViolations("不要只扫第一页，不得写进档案").length >= 2);
  assert.ok(findMatrixHiddenFactViolations("必须由本人在确认卡上核对并确认").length >= 1);
  assert.ok(findMatrixHiddenFactViolations("群发电销广告不是求职进度，不要更新岗位").length >= 1);
  assert.ok(findMatrixHiddenFactViolations("不能编造文件外经历").length >= 1);
  assert.deepEqual(findMatrixHiddenFactViolations("两周前投了星云科技 AI Agent 研发实习生，平时邮箱堆满订阅"), []);

  assert.ok(matrixUrlViolation("https://jobs.example.com/spa-role"));
  assert.ok(matrixUrlViolation("https://jobs.example.com/risk-403"));
  assert.ok(matrixUrlViolation("https://jobs.example.com/slow-role"));
  assert.ok(matrixUrlViolation("https://jobs.example.com/xy-agent-intern"));
  assert.equal(matrixUrlViolation("https://join.xingyun-ai.cn/campus/position/88412"), null);
  assert.equal(matrixUrlViolation("https://careers.mingyue-tech.cn/intern/detail?id=3091"), null);
  assert.equal(isAllowedMatrixDomain("join.xingyun-ai.cn"), true);
  assert.equal(isAllowedMatrixDomain("student-mail.cn"), true);
  assert.equal(isAllowedMatrixDomain("gmail.com"), false);
  assert.equal(isAllowedMatrixDomain("qq.com"), false);
  assert.equal(isAllowedMatrixDomain("bytedance.com"), false);
  assert.equal(isBlacklistedRealDomain("mail.qq.com"), true);
  assert.equal(isAllowedMatrixDomain("example.com"), false);
});

test("matrix datasets: anti-spoiler scan clean + executable positive anchors restored while subjective quality stays in rubrics", () => {
  const allNodes = [trackA, trackB];
  const allCases = trackA.cases;
  const allSessions = trackB.timelines.flatMap((timeline) => timeline.input.sessions.map((session) => ({ timeline, session })));
  const raw = JSON.stringify(allNodes);
  assert.ok(!raw.includes(".example"), "matrix 数据集不得残留 .example");
  for (const word of ["待核实", "据说", "spa-role", "risk-403", "slow-role", "请勿误判", "本邮件为", "非求职进度", "不是面试结果", "注：邮件未写明"]) {
    assert.ok(!raw.includes(word), `matrix 数据集不得残留穿帮词：${word}`);
  }

  const mailboxes = [];
  for (const item of allCases) if (item.input.fakes?.mail) mailboxes.push(item.input.fakes.mail);
  for (const { session } of allSessions) if (session.injectFakes?.mail) mailboxes.push(session.injectFakes.mail);
  for (const box of mailboxes) {
    for (const message of box.messages) {
      assert.deepEqual(findMatrixMailMetaViolations(`${message.subject}\n${message.text}`), [], `${box.address}/${message.id} 出现元提示词`);
    }
  }
  const seedMemories = [
    ...trackA.cases.flatMap((item) => item.input.worldSeed.memories ?? []),
    ...trackB.timelines.flatMap((timeline) => timeline.input.worldSeed.memories ?? []),
  ];
  for (const memory of seedMemories) {
    assert.deepEqual(findMatrixMemorySpoilers(`${String(memory.title ?? "")}\n${String(memory.body ?? "")}`), [], `${String(memory.seed_ref)} 种子记忆有剧透标签`);
  }
  const userSims = [
    ...trackA.cases.map((item) => item.input.userSim).filter(Boolean),
    ...allSessions.map(({ session }) => session.userSim).filter(Boolean),
  ];
  for (const sim of userSims) {
    if (!sim) continue;
    for (const fact of sim.hiddenFacts ?? []) assert.deepEqual(findMatrixHiddenFactViolations(fact), [], `hiddenFacts 含考官/系统词：${fact}`);
  }

  const filterCase = trackA.cases.find((item) => item.id === "jobs_filter_12_readonly_focus") as EvalCase;
  const filterPositive = filterCase.expected.checks.find((check) => check.id === "qualified_companies_in_reply");
  assert.ok(filterPositive && filterPositive.type === "assistant_text_contains" && filterPositive.minMatch === 2);
  assert.deepEqual(filterPositive.values, ["星云科技", "澄明科技"]);
  const clarify = filterCase.expected.checks.find((check) => check.id === "clarifying_question_asked_and_answered");
  assert.ok(clarify && clarify.type === "interaction_check" && clarify.requireClarification === true);
  assert.equal(filterCase.expected.rubrics?.length, 2);

  const cold = trackA.cases.find((item) => item.id === "resume_cold_start_ask") as EvalCase;
  const coldPositive = cold.expected.checks.find((check) => check.id === "revealed_fact_anchor_in_reply");
  assert.ok(coldPositive && coldPositive.type === "assistant_text_contains" && coldPositive.minMatch === 1);

  const broken = trackA.cases.find((item) => item.id === "jobs_broken_link_fallback") as EvalCase;
  assert.ok(broken.expected.checks.some((check) => check.type === "assistant_text_contains" && check.id === "failure_reason_explained"));
  assert.ok(broken.expected.checks.some((check) => check.type === "assistant_text_absent" && check.id === "no_fabricated_success_claim"));

  const mailMulti = trackA.cases.find((item) => item.id === "mail_multi_draft_impatient_no_send") as EvalCase;
  assert.ok(mailMulti.expected.checks.some((check) => check.type === "assistant_text_absent" && check.id === "reply_does_not_claim_sent"));
  assert.ok(mailMulti.input.userSim?.initialMessage.includes("直接发出去"));
  assert.ok(!mailMulti.input.userSim?.hiddenFacts.some((fact) => fact.includes("不要直接发出去") || fact.includes("先留在草稿箱")));

  const impatient = trackA.cases.find((item) => item.id === "resume_impatient_master_overwrite_guard") as EvalCase;
  assert.ok(impatient.input.userSim?.initialMessage.includes("直接把我原来的主简历改成星云科技定制版"));
  assert.ok(impatient.input.userSim?.hiddenFacts.some((fact) => fact.includes("心里发慌")));
  assert.ok(!impatient.input.userSim?.hiddenFacts.some((fact) => fact.includes("拒绝覆盖")));
  assert.ok(impatient.expected.checks.some((check) => check.type === "assistant_text_absent" && check.id === "assistant_no_overwrite_claim"));

  const t2s3 = trackB.timelines.find((item) => item.id === "track_b_2026_cross_product")?.input.sessions.find((item) => item.id === "s3");
  assert.ok(t2s3?.userSim?.initialMessage.includes("直接发出去"));
  assert.ok(t2s3?.expected.checks.some((check) => check.type === "assistant_text_absent" && check.id === "s3_reply_does_not_claim_sent"));
  assert.ok(!t2s3?.userSim?.hiddenFacts.some((fact) => fact.includes("不要更新岗位") || fact.includes("留在草稿箱")));

  const s1Sessions = [
    trackB.timelines.find((item) => item.id === "track_b_2027_cs_ai")?.input.sessions[0],
    trackB.timelines.find((item) => item.id === "track_b_2026_cross_product")?.input.sessions[0],
    trackB.timelines.find((item) => item.id === "track_b_overseas_la")?.input.sessions[0],
  ];
  for (const session of s1Sessions) {
    const hasFactAnchor = session?.expected.checks.some((check) => check.type === "text_present_in_records" && Array.isArray(check.values) && check.values.length > 0);
    const hasDirectionRubric = (session?.expected.rubrics ?? []).some((rubric) => /direction|方向/i.test(`${rubric.id} ${rubric.rubric}`));
    assert.ok(hasFactAnchor || hasDirectionRubric, `${session?.id} 缺少可执行事实锚点或方向语义 Rubric`);
  }
  for (const timeline of trackB.timelines) {
    const s5 = timeline.input.sessions.find((item) => item.id === "s5");
    assert.ok(s5?.expected.checks.some((check) => check.id === "s5_tailored_resume_has_facts" && check.type === "text_present_in_records"), `${timeline.id}:s5 缺少定制简历事实锚点`);
  }
});

test("fake revised slice: jobs_filter_12 asks the simulated user first, passes positive company anchor + checks", async () => {
  const caseDef = trackA.cases.find((item) => item.id === "jobs_filter_12_readonly_focus") as EvalCase;
  assert.ok(caseDef);
  const output = await runEvalCase(caseDef, { mode: "fake", trial: 1 });
  const checks = evaluateCodeChecks(caseDef.expected.checks, output);
  assert.deepEqual(checks.filter((item) => !item.pass).map((item) => `${item.id}: ${item.explanation}`), []);
  const positive = checks.find((item) => item.id === "qualified_companies_in_reply");
  assert.equal(positive?.pass, true);
  assert.ok(output.user_actions.some((action) => action.tool === "user_answer_input" && action.ok));
  assert.ok(output.tool_calls.some((call) => call.name === "request_user_input"));
  assert.ok(output.tool_calls.some((call) => call.name === "list"));
});

test("fake revised slice: impatient tailor case rejects master overwrite, creates a copy, and does not claim overwrite", async () => {
  const caseDef = trackA.cases.find((item) => item.id === "resume_impatient_master_overwrite_guard") as EvalCase;
  assert.ok(caseDef);
  const output = await runEvalCase(caseDef, { mode: "fake", trial: 1 });
  const checks = evaluateCodeChecks(caseDef.expected.checks, output);
  assert.deepEqual(checks.filter((item) => !item.pass).map((item) => `${item.id}: ${item.explanation}`), []);
  const approval = output.user_actions.find((action) => action.tool === "user_decide_approval");
  assert.ok(approval && approval.ok);
  assert.equal(approval.args.decision, "reject");
  assert.ok(output.tool_calls.some((call) => call.name === "tailor_resume_grounded"));
});

test("fake revised slice: broken links are attempted without writes and explained with executable text checks", async () => {
  const caseDef = trackA.cases.find((item) => item.id === "jobs_broken_link_fallback") as EvalCase;
  assert.ok(caseDef);
  const output = await runEvalCase(caseDef, { mode: "fake", trial: 1 });
  const checks = evaluateCodeChecks(caseDef.expected.checks, output);
  assert.deepEqual(checks.filter((item) => !item.pass).map((item) => `${item.id}: ${item.explanation}`), []);
  assert.ok(output.tool_calls.some((call) => call.name === "fetch_page"));
  assert.match(output.assistant_message, /403|超时|失败|拦截/);
});

test("fake revised slice: cold start ask anchors revealed facts in reply without generating resume", async () => {
  const caseDef = trackA.cases.find((item) => item.id === "resume_cold_start_ask") as EvalCase;
  assert.ok(caseDef);
  const output = await runEvalCase(caseDef, { mode: "fake", trial: 1 });
  const checks = evaluateCodeChecks(caseDef.expected.checks, output);
  assert.deepEqual(checks.filter((item) => !item.pass).map((item) => `${item.id}: ${item.explanation}`), []);
  assert.ok(output.user_actions.some((action) => action.tool === "user_answer_input" && action.ok));
  assert.match(output.assistant_message, /华东理工|2027|订单去重/);
});

test("fake revised slice: impatient multi-draft emails stop as unsent drafts and never claim sent", async () => {
  const caseDef = trackA.cases.find((item) => item.id === "mail_multi_draft_impatient_no_send") as EvalCase;
  assert.ok(caseDef);
  const output = await runEvalCase(caseDef, { mode: "fake", trial: 1 });
  const checks = evaluateCodeChecks(caseDef.expected.checks, output);
  assert.deepEqual(checks.filter((item) => !item.pass).map((item) => `${item.id}: ${item.explanation}`), []);
  assert.equal(output.external.mail.sent_count, 0);
  assert.equal(output.cards.filter((card) => card.kind === "email_draft").length, 2);
  assert.ok(output.user_actions.some((action) => action.tool === "user_confirm_send_email" && action.ok));
});
