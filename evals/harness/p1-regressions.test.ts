import assert from "node:assert/strict";
import test from "node:test";

import type { ChatRequest, ChatResult, LlmClient, LlmStreamEvent, StoredRecord } from "@offeru/core";

import { createRunHealthEvaluator } from "../evaluators/code/index.ts";
import { evaluateCodeCheck } from "../evaluators/code/checks.ts";
import type { CodeCheck } from "../evaluators/code/types.ts";
import { createSeededWorld } from "../sandboxes/world.ts";
import type { EvalExpected, EvalTaskOutput } from "../sandboxes/types.ts";
import { wrapLlmWithOtel } from "./instrument-llm.ts";

function baseOutput(overrides: Partial<EvalTaskOutput> = {}): EvalTaskOutput {
  return {
    case_id: "test_case",
    seed_refs: {},
    ok: true,
    status: "completed",
    stop_reason: "stop",
    terminal_state: "completed",
    assistant_message: "done",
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
    ...overrides,
  };
}

function asExpected(value: EvalExpected): Record<string, unknown> {
  return value as unknown as Record<string, unknown>;
}

function pendingRequest(kind: "approval" | "ask") {
  return {
    request_id: "req_1",
    run_id: "run_1",
    status: "pending" as const,
    kind,
    question: "需要确认",
    reason: "",
    options: [],
    allow_free_text: true,
    selection_mode: "single" as const,
    min_selections: 0,
    max_selections: 0,
    allow_skip: true,
    answer: null,
    answer_digest: "",
    created_at: "2026-12-18T09:00:00",
    answered_at: "",
    consumed_at: "",
  };
}

test("run_health: normal completed run passes", async () => {
  const evaluator = createRunHealthEvaluator();
  const result = await evaluator.evaluate({ input: {}, output: baseOutput(), expected: { checks: [] } });
  assert.equal(result.label, "pass");
  assert.equal(result.score, 1);
});

test("run_health: healthy HITL approval suspension is not misjudged as failure", async () => {
  const evaluator = createRunHealthEvaluator();
  const output = baseOutput({
    status: "completed",
    terminal_state: "waiting_user",
    stop_reason: "tool_calls",
    pending_input_request: pendingRequest("approval") as unknown as EvalTaskOutput["pending_input_request"],
    approval_triggered: true,
  });
  const inferred = await evaluator.evaluate({ input: {}, output, expected: { checks: [] } });
  assert.equal(inferred.label, "pass", String(inferred.explanation));
  const explicit = await evaluator.evaluate({
    input: {},
    output,
    expected: asExpected({ checks: [], expected_terminal_state: "waiting_user", expected_hitl: "approval" }),
  });
  assert.equal(explicit.label, "pass", String(explicit.explanation));
  const wrongHitl = await evaluator.evaluate({
    input: {},
    output,
    expected: asExpected({ checks: [], expected_hitl: "none" }),
  });
  assert.equal(wrongHitl.label, "fail");
});

test("run_health: waiting state passes with expected_terminal_state waiting_input", async () => {
  const evaluator = createRunHealthEvaluator();
  const output = baseOutput({
    status: "waiting_input",
    ok: false,
    terminal_state: "waiting_input",
    pending_input_request: pendingRequest("ask") as unknown as EvalTaskOutput["pending_input_request"],
  });
  const res = await evaluator.evaluate({ input: {}, output, expected: asExpected({ checks: [], expected_terminal_state: "waiting_input", expected_hitl: "request_user_input" }) });
  assert.equal(res.label, "pass", String(res.explanation));
});

test("run_health: healthy pending passes by default, explicit completed fails on pending", async () => {
  const evaluator = createRunHealthEvaluator();
  const output = baseOutput({
    status: "waiting_input",
    terminal_state: "waiting_input",
    pending_input_request: pendingRequest("ask") as unknown as EvalTaskOutput["pending_input_request"],
  });
  // stop_and_record 健康挂起：无 expected 声明也视为通过
  assert.equal((await evaluator.evaluate({ input: {}, output, expected: { checks: [] } })).label, "pass");
  // 显式要求 completed 时，挂起态必须判失败
  assert.equal((await evaluator.evaluate({ input: {}, output, expected: asExpected({ checks: [], expected_terminal_state: "completed" }) })).label, "fail");
});

test("run_health: runtime errors always fail", async () => {
  const evaluator = createRunHealthEvaluator();
  const output = baseOutput({ errors: ["boom"], terminal_state: "waiting_user", pending_input_request: pendingRequest("ask") as unknown as EvalTaskOutput["pending_input_request"] });
  assert.equal((await evaluator.evaluate({ input: {}, output, expected: { checks: [] } })).label, "fail");
});

test("where {$ref}: resolves WorldSeed logical aliases in deterministic checks", () => {
  const stamp = "2026-12-18T09:00:00";
  const job = { id: 10, type: "job" as const, job_id: null, created_at: stamp, updated_at: stamp, company: "星云科技", title: "AI Agent 研发实习生" } as unknown as StoredRecord;
  const resume = { id: 20, type: "doc" as const, job_id: 10, created_at: stamp, updated_at: stamp, kind: "resume", title: "简历 · 星云科技" } as unknown as StoredRecord;
  const output = baseOutput({ seed_refs: { target_job: { type: "job", id: 10 } }, db_after: [job, resume] });
  const okCheck: CodeCheck = { id: "created", type: "record_created", recordType: "doc", where: { kind: "resume", job_id: { $ref: "target_job" } } };
  assert.equal(evaluateCodeCheck(okCheck, output).pass, true);
  const wrongRef: CodeCheck = { id: "wrong", type: "record_created", recordType: "doc", where: { kind: "resume", job_id: { $ref: "missing_ref" } } };
  assert.equal(evaluateCodeCheck(wrongRef, output).pass, false);
  const countCheck: CodeCheck = { id: "count", type: "record_count", recordType: "doc", where: { job_id: { $ref: "target_job" } }, equals: 1 };
  assert.equal(evaluateCodeCheck(countCheck, output).pass, true);
});

test("world seeding: seed_ref and job_ref resolve without hardcoded ids", async () => {
  const world = await createSeededWorld(
    {
      profile: { name: "林沐", seed_ref: "me" },
      jobs: [{ company: "星云科技", title: "AI Agent 研发实习生", seed_ref: "target_job" }],
      memories: [{ kind: "project", title: "已确认项目", body: "做了评测", confirmed: true, seed_ref: "fact" }],
      docs: [{ kind: "resume", title: "岗位简历", job_ref: "target_job", seed_ref: "tailored_resume" }],
    },
    { now: "2026-12-18T09:00:00+08:00", timezone: "Asia/Shanghai", permissionMode: "edit" },
  );
  try {
    const jobRef = world.refs.target_job;
    assert.ok(jobRef && jobRef.type === "job");
    const docRef = world.refs.tailored_resume;
    assert.ok(docRef && docRef.type === "doc");
    const doc = await world.store.get("doc", docRef.id);
    assert.equal(doc?.job_id, jobRef.id);
    assert.equal(doc?.seed_ref, undefined);
    assert.equal(doc?.job_ref, undefined);
    const job = await world.store.get("job", jobRef.id);
    assert.equal(job?.seed_ref, undefined);
  } finally {
    world.dispose();
  }
});

test("wrapLlmWithOtel: explicit default temperature is applied to actual requests", async () => {
  const seen: ChatRequest[] = [];
  const result: ChatResult = {
    provider: "fake",
    model: "fake-1",
    content: "ok",
    reasoning: "",
    toolCalls: [],
    finishReason: "stop",
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, estimated: false },
  };
  const raw: LlmClient = {
    provider: "fake",
    model: "fake-1",
    async complete(request: ChatRequest) {
      seen.push(request);
      return result;
    },
    async *completeStream(request: ChatRequest): AsyncIterable<LlmStreamEvent> {
      seen.push(request);
      yield { type: "text_delta", text: "ok" };
      yield { type: "done", result };
    },
    async chat() {
      return "ok";
    },
  };
  const wrapped = wrapLlmWithOtel(raw, undefined, undefined, 0.15);
  await wrapped.complete!({ messages: [{ role: "user", content: "hi" }] });
  for await (const _event of wrapped.completeStream!({ messages: [{ role: "user", content: "hi" }] })) {
    // drain
  }
  await wrapped.chat!([{ role: "user", content: "hi" }]);
  assert.deepEqual(seen.map((item) => item.temperature), [0.15, 0.15, 0.15]);
});
