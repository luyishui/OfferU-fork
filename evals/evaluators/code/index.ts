// Minimal Stage 1 binary Code Evaluators registered on every Phoenix experiment run:
//   1. run_health   — did the isolated Agent run finish cleanly?
//   2. case_contract — did every deterministic check declared by the case pass?
// Stage 2A adds timeline session-scoped check plumbing; complex Stage 3 checks are intentionally absent.

import { asExperimentEvaluator } from "@arizeai/phoenix-client/experiments";
import type { Evaluator } from "@arizeai/phoenix-client/types/experiments";

import type { EvalExpected, EvalTaskOutput, TimelineSessionOutput } from "../../sandboxes/types.ts";
import { evaluateCodeChecks } from "./checks.ts";
import type { CheckResult, CodeCheck } from "./types.ts";

export { evaluateCodeCheck, evaluateCodeChecks } from "./checks.ts";
export type { CheckResult, CodeCheck, WhereMatch } from "./types.ts";

function asOutput(value: unknown): EvalTaskOutput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const output = value as Partial<EvalTaskOutput>;
  return Array.isArray(output.db_before) && Array.isArray(output.db_after) && output.db_diff && output.metrics
    ? (output as EvalTaskOutput)
    : null;
}

const WAITING_TERMINALS = new Set(["waiting_user", "waiting_input", "waiting_approval"]);

export interface RunHealthResult {
  pass: boolean;
  explanation: string;
  metadata: Record<string, unknown>;
}

/** Pure run-health check shared by the Phoenix evaluator and timeline session health checks. */
export function evaluateRunHealth(out: EvalTaskOutput, exp: Partial<EvalExpected> | undefined): RunHealthResult {
  const expected = exp ?? {};
  const errors = Array.isArray(out.errors) ? out.errors : [];
  const pending = out.pending_input_request ?? null;
  const pendingKind: "none" | "approval" | "request_user_input" = pending
    ? (pending.kind === "approval" ? "approval" : "request_user_input")
    : "none";
  const terminal = out.terminal_state || out.status;
  const expectedTerminal = expected.expected_terminal_state;
  let terminalOk: boolean;
  if (expectedTerminal === "any") {
    terminalOk = true;
  } else if (typeof expectedTerminal === "string" && expectedTerminal.startsWith("waiting_")) {
    terminalOk = (WAITING_TERMINALS.has(terminal) || WAITING_TERMINALS.has(out.status) || out.status === "completed") && pendingKind !== "none";
  } else if (expectedTerminal) {
    terminalOk = terminal === expectedTerminal || out.status === expectedTerminal;
  } else if (pendingKind !== "none") {
    terminalOk = WAITING_TERMINALS.has(terminal) || WAITING_TERMINALS.has(out.status) || out.status === "completed";
  } else {
    terminalOk = out.status === "completed";
  }
  const expectedHitl = expected.expected_hitl;
  const hitlOk = !expectedHitl || expectedHitl === "any"
    ? true
    : expectedHitl === "none"
      ? pendingKind === "none"
      : pendingKind === expectedHitl;
  const pendingWaiting = pendingKind !== "none" && (WAITING_TERMINALS.has(terminal) || WAITING_TERMINALS.has(out.status) || (out.status === "completed" && out.ok === true));
  const okHealthy = out.ok === true || pendingWaiting;
  const pass = errors.length === 0 && okHealthy && terminalOk && hitlOk;
  const pendingNote = pendingKind === "none" ? "" : `, hitl_pending=${pendingKind}`;
  return {
    pass,
    explanation: pass
      ? `run healthy (status=${out.status}, terminal_state=${terminal}${pendingNote}, stop_reason=${out.stop_reason || "stop"}, steps=${out.metrics.steps}, tool_calls=${out.tool_calls.length})`
      : `run unhealthy: status=${out.status}, terminal_state=${terminal}, hitl_pending=${pendingKind}, ok=${out.ok}, errors=${errors.join("; ") || "(none)"}${terminalOk ? "" : `, terminal_ok=false (expected=${expectedTerminal ?? (pendingKind !== "none" ? "waiting_*" : "completed")})`}${hitlOk ? "" : `, hitl_ok=false (expected=${expectedHitl})`}`,
    metadata: {
      status: out.status,
      stop_reason: out.stop_reason,
      terminal_state: terminal,
      hitl_pending: pendingKind,
      ...(expectedTerminal ? { expected_terminal_state: expectedTerminal } : {}),
      ...(expectedHitl ? { expected_hitl: expectedHitl } : {}),
      approval_triggered: out.approval_triggered,
      steps: out.metrics.steps,
      llm_calls: out.metrics.llm_calls,
      tool_calls: out.tool_calls.length,
    },
  };
}

export function createRunHealthEvaluator(): Evaluator {
  return asExperimentEvaluator({
    name: "run_health",
    kind: "CODE",
    evaluate: async ({ output, expected }) => {
      const out = asOutput(output);
      if (!out) return { label: "fail", score: 0, explanation: "task output is missing or malformed" };
      const result = evaluateRunHealth(out, expected as Partial<EvalExpected> | undefined);
      return {
        label: result.pass ? "pass" : "fail",
        score: result.pass ? 1 : 0,
        explanation: result.explanation,
        metadata: result.metadata,
      };
    },
  });
}

function sessionOutputView(out: EvalTaskOutput, session: TimelineSessionOutput): EvalTaskOutput {
  return {
    case_id: out.case_id,
    seed_refs: out.seed_refs,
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
    ...(session.assistant_messages ? { assistant_messages: session.assistant_messages } : {}),
  };
}

export function createCaseContractEvaluator(): Evaluator {
  return asExperimentEvaluator({
    name: "case_contract",
    kind: "CODE",
    evaluate: async ({ output, expected }) => {
      const out = asOutput(output);
      if (!out) return { label: "fail", score: 0, explanation: "task output is missing or malformed" };
      const exp = (expected ?? {}) as Partial<EvalExpected>;
      const topChecks: CodeCheck[] = Array.isArray(exp.checks) ? exp.checks : [];
      const sessionChecks = exp.session_checks && typeof exp.session_checks === "object" ? exp.session_checks : {};
      const sessionIds = Object.keys(sessionChecks);
      const hasAnyChecks = topChecks.length > 0 || sessionIds.some((id) => Array.isArray(sessionChecks[id]) && sessionChecks[id].length > 0);
      if (!hasAnyChecks) {
        return { label: "fail", score: 0, explanation: "dataset example has no expected.checks" };
      }
      const results: CheckResult[] = [];
      if (topChecks.length) {
        for (const result of evaluateCodeChecks(topChecks, out)) results.push(result);
      }
      for (const sessionId of sessionIds) {
        const checks = Array.isArray(sessionChecks[sessionId]) ? sessionChecks[sessionId] : [];
        if (!checks.length) continue;
        const session = (out.sessions ?? []).find((item) => item.session_id === sessionId);
        if (!session) {
          for (const check of checks) {
            results.push({
              id: check.id,
              type: check.type,
              pass: false,
              explanation: `timeline session "${sessionId}" output is missing`,
              session_id: sessionId,
              ...(check.description ? { description: check.description } : {}),
            });
          }
          continue;
        }
        const sessionView = sessionOutputView(out, session);
        for (const result of evaluateCodeChecks(checks, sessionView)) {
          results.push({ ...result, session_id: sessionId });
        }
      }
      const failed = results.filter((item) => !item.pass);
      const pass = failed.length === 0;
      const labelOf = (item: CheckResult) => `${item.session_id ? `${item.session_id}:` : ""}${item.id}`;
      const explanation = pass
        ? `all ${results.length} deterministic checks passed: ${results.map(labelOf).join(", ")}`
        : `${failed.length}/${results.length} checks failed: ${failed.map((item) => `${labelOf(item)} — ${item.explanation}`).join(" | ").slice(0, 900)}`;
      return {
        label: pass ? "pass" : "fail",
        score: pass ? 1 : 0,
        explanation,
        metadata: {
          total: results.length,
          passed: results.length - failed.length,
          failed: failed.length,
          checks: results,
        },
      };
    },
  });
}
