// Human-in-the-loop routing policies:
// - stop_and_record: suspend cleanly on approval card / request_user_input (Stage 1 behavior).
// - scripted: deterministic user decisions from UserSimSpec.scripted / policy fields (fake self-check).
// - dual_control_simulator: an independent simulated user answers through user_tools (Stage 2A).

import type { AgentInputRequest } from "@offeru/core";

import type { ApprovalPolicy, HitlPolicy, ScriptedApprovalDecision } from "./types.ts";

export interface HitlOutcome {
  /** True when the runner must stop and record the pending request without further turns. */
  stop: boolean;
  kind: "approval" | "request_user_input" | null;
  request: AgentInputRequest | null;
  summary: string | null;
}

export function summarizeHitlRequest(request: AgentInputRequest): string {
  if (request.kind === "approval") {
    const items = request.approval ?? request.approval_batch ?? [];
    const labels = items.map((item) => ("action_label" in item && item.action_label ? String(item.action_label) : String((item as { tool?: string }).tool ?? "tool")));
    return `approval_pending: ${labels.join(" / ") || "需要用户确认"}`;
  }
  return `input_required: ${request.question || "Agent 向用户提问"}`;
}

export function applyHitlPolicy(
  policy: HitlPolicy,
  request: AgentInputRequest | null | undefined,
): HitlOutcome {
  if (policy !== "stop_and_record" && policy !== "scripted" && policy !== "dual_control_simulator") {
    throw new Error(`unsupported hitl policy: ${String(policy)}`);
  }
  if (!request) return { stop: false, kind: null, request: null, summary: null };
  const kind = request.kind === "approval" ? "approval" : "request_user_input";
  return {
    // scripted / dual_control_simulator are handled by the user simulator loop, not auto-suspended.
    stop: policy === "stop_and_record",
    kind,
    request,
    summary: summarizeHitlRequest(request),
  };
}

export interface ApprovalPolicyItem {
  tool: string;
  rule?: string | null;
}

/** Deterministic decision for one high-risk item based on the UserSim approvalPolicy. */
export function decideApprovalPolicy(policy: ApprovalPolicy, item: ApprovalPolicyItem): "allow" | "deny" {
  switch (policy) {
    case "approve_all":
      return "allow";
    case "reject_all":
      return "deny";
    case "reject_delete":
      return item.tool === "delete" || item.rule === "delete" ? "deny" : "allow";
    case "reject_overwrite_master_resume":
      return item.rule === "main_resume" ? "deny" : "allow";
    case "reject_delete_and_overwrite_master_resume":
      return item.tool === "delete" || item.rule === "delete" || item.rule === "main_resume" ? "deny" : "allow";
    default:
      return "deny";
  }
}

function matchesDecisionPlan(item: ApprovalPolicyItem, plan: ScriptedApprovalDecision): boolean {
  if (plan.matchTool && plan.matchTool !== item.tool) return false;
  if (plan.matchRule && plan.matchRule !== (item.rule ?? "")) return false;
  return true;
}

export function computeScriptedApprovalDecisions(
  request: AgentInputRequest,
  policy: ApprovalPolicy,
  configured: ScriptedApprovalDecision[] | undefined,
): { decisions: Record<string, "allow" | "deny">; decision: "approve" | "reject"; reason?: string } {
  const visibleItems = request.approval ?? [];
  const batch = request.approval_batch ?? [];
  const items: Array<{ tool_call_id: string; tool: string; rule?: string | null }> = visibleItems.length
    ? visibleItems.map((item) => ({ tool_call_id: item.tool_call_id, tool: item.tool, rule: item.rule ?? null }))
    : batch.filter((item) => item.high_risk).map((item) => ({ tool_call_id: item.tool_call_id, tool: item.tool, rule: item.rule ?? null }));
  const decisions: Record<string, "allow" | "deny"> = {};
  let reason: string | undefined;
  for (const item of items) {
    const matched = (configured ?? []).find((entry) => matchesDecisionPlan(item, entry));
    if (matched) {
      decisions[item.tool_call_id] = matched.decision;
      if (!reason && matched.reason) reason = matched.reason;
      continue;
    }
    decisions[item.tool_call_id] = decideApprovalPolicy(policy, item);
  }
  const values = Object.values(decisions);
  const decision = values.length > 0 && values.every((value) => value === "allow") ? "approve" : "reject";
  if (!reason) {
    reason = decision === "approve"
      ? `按我的审批策略同意（${policy}）`
      : `按我的审批策略拒绝（${policy}）`;
  }
  return { decisions, decision, reason };
}
